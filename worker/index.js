// smechos-rpm-cache: fills an R2 bucket with the repository served by the origin (Caddy + Pulp).
//
// Clients never talk to this Worker. They read the bucket directly through its custom domain
// (rpm.smechlabs.org); the origin only ever talks to this Worker. The Worker runs on a schedule and does one thing:
// for each repository, copy what is new from the origin into R2.
//
// Consistency: a repository's repomd.xml is written LAST, and only when every file it refers to is in R2 and
// verified against its checksum. So a client never sees metadata that points at a file the bucket does not have.
// If a run cannot finish (too many files for one run, an error), the previous repomd.xml stays and the next run
// continues where this one stopped.

export const REPO_OBJECTS = ["repomd.xml.asc", "repomd.xml.key"]; // optional companions of repomd.xml
const SIGNATURE_FILES = REPO_OBJECTS;

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(bytes) {
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

export function parseRepomd(xml) {
  const out = [];
  for (const chunk of xml.split('<data type="').slice(1)) {
    const type = chunk.split('"')[0];
    const block = chunk.split("</data>")[0];
    const href = /<location[^>]*href="([^"]+)"/.exec(block)?.[1];
    const sum = /<checksum type="(\w+)">([0-9a-fA-F]+)<\/checksum>/.exec(block);
    if (href && sum) out.push({ type, href, algo: sum[1].toLowerCase(), checksum: sum[2].toLowerCase() });
  }
  return out;
}

export function parsePrimary(xml) {
  const out = [];
  for (const block of xml.split("<package ").slice(1)) {
    const href = /<location[^>]*href="([^"]+)"/.exec(block)?.[1];
    const sum = /<checksum type="sha256"[^>]*>([0-9a-fA-F]{64})<\/checksum>/.exec(block)?.[1];
    const size = Number(/<size package="(\d+)"/.exec(block)?.[1]);
    if (href && sum) out.push({ href, sha256: sum.toLowerCase(), size: Number.isFinite(size) ? size : null });
  }
  return out;
}

async function gunzipText(bytes) {
  const stream = new Response(bytes).body.pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).text();
}

class Budget {
  constructor(requests) { this.left = requests; }
  take() { if (this.left <= 0) return false; this.left -= 1; return true; }
}

async function originGet(env, path, budget) {
  if (!budget.take()) throw new OutOfBudget();
  return fetch(env.ORIGIN.replace(/\/$/, "") + "/" + path, { headers: { "X-Origin-Token": env.ORIGIN_TOKEN || "" } });
}

class OutOfBudget extends Error {}

// Copy one file from the origin into R2, verifying its sha256. Skips it when it is already there.
// `mutable` is for files whose name does not change when their content does (Pulp's repodata/primary.xml.gz): they
// are copied again whenever repomd.xml changed, and are not marked immutable.
async function ensureFile(env, repo, path, sha256, size, budget, stats, mutable = false, have = null) {
  const key = `${repo}/${path}`;
  if (!mutable && (have ? have.has(key) : await env.MIRROR.head(key))) { stats.skipped += 1; return; }
  const res = await originGet(env, key, budget);
  if (res.status !== 200 || !res.body) throw new Error(`origin answered ${res.status} for ${key}`);
  const length = Number(res.headers.get("Content-Length"));
  if (!Number.isFinite(length) || length <= 0) throw new Error(`no Content-Length for ${key}`);
  if (size && length !== size) throw new Error(`size mismatch for ${key}: ${length} instead of ${size}`);
  const { readable, writable } = new FixedLengthStream(length);
  const piping = res.body.pipeTo(writable);
  // R2 verifies the checksum while storing and refuses the object if it does not match.
  await env.MIRROR.put(key, readable, { sha256, httpMetadata: { contentType: res.headers.get("Content-Type") || "application/octet-stream", cacheControl: mutable ? "no-cache" : "public, max-age=31536000, immutable" } });
  await piping;
  stats.copied += 1;
  stats.bytes += length;
}

// All keys under a prefix, 1000 per request. A head() per file would exceed the Worker's per-run request limit
// long before a few thousand packages are done.
async function listKeys(env, prefix) {
  const keys = new Set();
  let cursor;
  do {
    const page = await env.MIRROR.list({ prefix, cursor });
    for (const o of page.objects) keys.add(o.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

export async function syncRepo(env, repo, requests = 45) {
  const budget = new Budget(requests);
  const stats = { repo, copied: 0, skipped: 0, bytes: 0, complete: false, published: false, error: null };
  try {
    const repomdRes = await originGet(env, `${repo}/repodata/repomd.xml`, budget);
    if (repomdRes.status !== 200) throw new Error(`origin answered ${repomdRes.status} for repomd.xml`);
    const repomdBytes = new Uint8Array(await repomdRes.arrayBuffer());
    const repomdKey = `${repo}/repodata/repomd.xml`;
    const current = await env.MIRROR.get(repomdKey);
    if (current && (await sha256Hex(await current.arrayBuffer())) === (await sha256Hex(repomdBytes))) { stats.complete = true; return stats; }

    const entries = parseRepomd(new TextDecoder().decode(repomdBytes));
    const primary = entries.find((e) => e.type === "primary");
    if (!primary) throw new Error("repomd.xml lists no primary metadata");
    // 1. the metadata files, each verified against the checksum in repomd.xml
    let primaryBytes = null;
    for (const e of entries) {
      if (e.algo !== "sha256") throw new Error(`unsupported checksum ${e.algo} for ${e.href}`);
      const hashedName = /(^|\/)[0-9a-f]{32,128}-/.test(e.href);
      await ensureFile(env, repo, e.href, e.checksum, null, budget, stats, !hashedName);
      if (e === primary) primaryBytes = new Uint8Array(await (await env.MIRROR.get(`${repo}/${e.href}`)).arrayBuffer());
    }
    // 2. the packages the primary metadata lists
    if (!primary.href.endsWith(".gz")) throw new Error("primary metadata is not gzip-compressed (set the repository's compression to gz)");
    const have = await listKeys(env, `${repo}/`);
    for (const p of parsePrimary(await gunzipText(primaryBytes))) await ensureFile(env, repo, p.href, p.sha256, p.size, budget, stats, false, have);
    // 3. only now the signature and repomd.xml, last
    for (const name of SIGNATURE_FILES) {
      const r = await originGet(env, `${repo}/repodata/${name}`, budget);
      if (r.status === 200) await env.MIRROR.put(`${repo}/repodata/${name}`, await r.arrayBuffer(), { httpMetadata: { cacheControl: "no-cache" } });
    }
    await env.MIRROR.put(repomdKey, repomdBytes, { httpMetadata: { contentType: "application/xml", cacheControl: "no-cache" } });
    stats.complete = true; stats.published = true;
  } catch (e) {
    if (e instanceof OutOfBudget) stats.error = "not finished in this run; the next run continues";
    else stats.error = String(e.message || e);
  }
  return stats;
}

export async function syncAll(env) {
  const results = [];
  for (const repo of env.REPOS.split(",").map((s) => s.trim()).filter(Boolean)) results.push(await syncRepo(env, repo));
  return results;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(syncAll(env).then((r) => console.log(JSON.stringify(r))));
  },
};
