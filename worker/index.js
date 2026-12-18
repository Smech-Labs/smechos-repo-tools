// smechos-rpm-cache: a pull-through cache for rpm.smechlabs.org, in its own Worker tier.
//
// It does one thing: for the immutable files of the repository (packages and hashed metadata) it keeps a copy in
// R2. A miss is fetched from the origin (Caddy + Pulp), stored in R2 and served from there; a hit is served from R2.
// Everything else (repomd.xml and its signature, keys, README) passes straight through to the origin, uncached.
//
// Withdrawing a package: delete its object from the R2 bucket (key = "v1" + the URL path) and remove it from the
// origin. Nothing else caches it for longer than a request.

export const PREFIX = "v1";
export const MAX_OBJECT = 2 * 1024 * 1024 * 1024; // 2 GiB: larger than any package we expect

// Only these paths are ever stored. Anything else is passed through. The allowlist also keeps odd paths
// (traversal, double slashes, query tricks) out of the R2 key space.
const SEG = "[A-Za-z0-9][A-Za-z0-9._+~-]*";
const PACKAGE = new RegExp(`^/${SEG}/${SEG}/Packages/(?:${SEG}/)*${SEG}\\.rpm$`);
const HASHED_METADATA = new RegExp(`^/${SEG}/${SEG}/repodata/[0-9a-f]{32,128}-${SEG}$`);

export function isImmutable(pathname) {
  if (pathname.includes("//") || pathname.includes("..")) return false;
  return PACKAGE.test(pathname) || HASHED_METADATA.test(pathname);
}

export function parseRange(header, size) {
  // Single byte ranges only: "bytes=a-b", "bytes=a-", "bytes=-n". Anything else: no range (the whole object).
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0) return { invalid: true };
    return { offset: Math.max(0, size - n), length: Math.min(n, size) };
  }
  const start = Number(m[1]);
  if (start >= size) return { invalid: true };
  const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (end < start) return { invalid: true };
  return { offset: start, length: end - start + 1 };
}

function headersFor(object, extra) {
  const h = new Headers();
  h.set("Content-Type", object.httpMetadata?.contentType || "application/octet-stream");
  h.set("Cache-Control", "public, max-age=31536000, immutable");
  h.set("Accept-Ranges", "bytes");
  if (object.httpEtag) h.set("ETag", object.httpEtag);
  for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return h;
}

async function serve(request, env, key, state) {
  const head = await env.CACHE.head(key);
  if (!head) return null;
  const size = head.size;
  const range = parseRange(request.headers.get("Range"), size);
  if (range && range.invalid) {
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}`, "X-Smech-Cache": state } });
  }
  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers: headersFor(head, { "Content-Length": String(size), "X-Smech-Cache": state }) });
  }
  const object = await env.CACHE.get(key, range ? { range: { offset: range.offset, length: range.length } } : undefined);
  if (!object) return null;
  if (range) {
    const h = headersFor(object, { "Content-Length": String(range.length), "Content-Range": `bytes ${range.offset}-${range.offset + range.length - 1}/${size}`, "X-Smech-Cache": state });
    return new Response(object.body, { status: 206, headers: h });
  }
  return new Response(object.body, { status: 200, headers: headersFor(object, { "Content-Length": String(size), "X-Smech-Cache": state }) });
}

async function fetchFromOrigin(request) {
  // A plain full GET of the same URL: a Worker's subrequest to its own zone goes to the origin, not back to the Worker.
  return fetch(new Request(request.url, { method: "GET", headers: { Accept: request.headers.get("Accept") || "*/*" } }));
}

export default {
  async fetch(request, env) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    const url = new URL(request.url);
    if (!isImmutable(url.pathname)) return fetch(request); // mutable or unknown: straight to the origin, never stored

    const key = PREFIX + url.pathname;
    const hit = await serve(request, env, key, "HIT");
    if (hit) return hit;

    const origin = await fetchFromOrigin(request);
    if (origin.status !== 200 || !origin.body) return origin; // 404 and errors are passed on and never stored
    const length = Number(origin.headers.get("Content-Length"));
    if (!Number.isFinite(length) || length <= 0 || length > MAX_OBJECT) {
      // Unknown or oversized: serve it without storing.
      return new Response(origin.body, { status: 200, headers: origin.headers });
    }
    // Store first, then serve from R2 (no tee, so a slow client cannot make the Worker buffer a whole package).
    const { readable, writable } = new FixedLengthStream(length);
    const pipe = origin.body.pipeTo(writable);
    await env.CACHE.put(key, readable, { httpMetadata: { contentType: origin.headers.get("Content-Type") || "application/octet-stream" } });
    await pipe;
    const fresh = await serve(request, env, key, "MISS");
    return fresh || origin; // R2 refused or lost it: nothing sensible left to serve but an error
  },
};

// FixedLengthStream is provided by the Workers runtime; tests define their own.
