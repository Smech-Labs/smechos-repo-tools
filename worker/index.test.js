import test from "node:test";
import assert from "node:assert/strict";
import worker, { isImmutable, parseRange, MAX_OBJECT } from "./index.js";

// The Workers runtime provides FixedLengthStream; a pass-through stream stands in for it here.
globalThis.FixedLengthStream = class {
  constructor(length) { this.length = length; const ts = new TransformStream(); this.readable = ts.readable; this.writable = ts.writable; }
};

function fakeR2() {
  const store = new Map();
  const enc = new TextEncoder();
  const objectOf = (key, entry, bytes) => ({
    key, size: entry.bytes.length, httpEtag: '"' + key.length + '"', httpMetadata: entry.meta,
    body: new Response(bytes).body,
  });
  return {
    store,
    async head(key) { const e = store.get(key); return e ? objectOf(key, e, e.bytes) : null; },
    async get(key, opts) {
      const e = store.get(key); if (!e) return null;
      const bytes = opts?.range ? e.bytes.slice(opts.range.offset, opts.range.offset + opts.range.length) : e.bytes;
      return objectOf(key, e, bytes);
    },
    async put(key, stream, opts) { store.set(key, { bytes: new Uint8Array(await new Response(stream).arrayBuffer()), meta: opts?.httpMetadata }); },
    async delete(key) { store.delete(key); },
  };
}

function withOrigin(handler) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => { const req = input instanceof Request ? input : new Request(input); calls.push(req.method + " " + new URL(req.url).pathname); return handler(req); };
  return { calls, restore() { globalThis.fetch = original; } };
}

const PKG = "https://rpm.smechlabs.org/rolling/x86_64/Packages/s/smechos-test-1.0-1.smech1.noarch.rpm";
const body = new TextEncoder().encode("0123456789abcdefghij");
const rpmResponse = () => new Response(body, { status: 200, headers: { "Content-Type": "application/x-rpm", "Content-Length": String(body.length) } });

test("only packages and hashed metadata are immutable", () => {
  assert.equal(isImmutable("/rolling/x86_64/Packages/s/a-1-1.noarch.rpm"), true);
  assert.equal(isImmutable("/rolling-testing-nonfree/x86_64/Packages/k/kmod-1.2~rc1-3.x86_64.rpm"), true);
  assert.equal(isImmutable("/rolling/x86_64/repodata/" + "a".repeat(64) + "-primary.xml.zst"), true);
  for (const p of ["/rolling/x86_64/repodata/repomd.xml", "/rolling/x86_64/repodata/repomd.xml.asc", "/keys/RPM-GPG-KEY-smechos-dev", "/README.txt",
    "/rolling/x86_64/Packages/../../etc.rpm", "/rolling/x86_64/Packages//a.rpm", "/rolling/x86_64/Packages/a.txt", "/pulp/api/v3/status/", "/rolling/x86_64/repodata/ABC-primary.xml.zst"]) {
    assert.equal(isImmutable(p), false, p);
  }
});

test("byte ranges", () => {
  assert.deepEqual(parseRange("bytes=0-9", 100), { offset: 0, length: 10 });
  assert.deepEqual(parseRange("bytes=90-", 100), { offset: 90, length: 10 });
  assert.deepEqual(parseRange("bytes=-5", 100), { offset: 95, length: 5 });
  assert.deepEqual(parseRange("bytes=50-500", 100), { offset: 50, length: 50 });
  assert.equal(parseRange("bytes=100-", 100).invalid, true);
  assert.equal(parseRange("bytes=9-3", 100).invalid, true);
  assert.equal(parseRange(null, 100), null);
  assert.equal(parseRange("bytes=0-1,5-6", 100), null);
});

test("a miss is fetched once, stored, and then served from R2", async () => {
  const env = { CACHE: fakeR2() }; const origin = withOrigin(rpmResponse);
  try {
    const first = await worker.fetch(new Request(PKG), env);
    assert.equal(first.status, 200); assert.equal(first.headers.get("X-Smech-Cache"), "MISS");
    assert.deepEqual(new Uint8Array(await first.arrayBuffer()), body);
    const second = await worker.fetch(new Request(PKG), env);
    assert.equal(second.headers.get("X-Smech-Cache"), "HIT");
    assert.equal(second.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
    assert.deepEqual(new Uint8Array(await second.arrayBuffer()), body);
    assert.equal(origin.calls.length, 1, "the origin must be asked only once: " + origin.calls);
    assert.ok(env.CACHE.store.has("v1/rolling/x86_64/Packages/s/smechos-test-1.0-1.smech1.noarch.rpm"));
  } finally { origin.restore(); }
});

test("range requests are answered from R2 with 206", async () => {
  const env = { CACHE: fakeR2() }; const origin = withOrigin(rpmResponse);
  try {
    await (await worker.fetch(new Request(PKG), env)).arrayBuffer();
    const r = await worker.fetch(new Request(PKG, { headers: { Range: "bytes=5-9" } }), env);
    assert.equal(r.status, 206); assert.equal(r.headers.get("Content-Range"), "bytes 5-9/20");
    assert.equal(await r.text(), "56789");
    const bad = await worker.fetch(new Request(PKG, { headers: { Range: "bytes=500-" } }), env);
    assert.equal(bad.status, 416);
    const head = await worker.fetch(new Request(PKG, { method: "HEAD" }), env);
    assert.equal(head.status, 200); assert.equal(head.headers.get("Content-Length"), "20"); assert.equal((await head.arrayBuffer()).byteLength, 0);
  } finally { origin.restore(); }
});

test("a range request on a cold cache stores the whole object first", async () => {
  const env = { CACHE: fakeR2() }; const origin = withOrigin(rpmResponse);
  try {
    const r = await worker.fetch(new Request(PKG, { headers: { Range: "bytes=0-3" } }), env);
    assert.equal(r.status, 206); assert.equal(await r.text(), "0123");
    assert.equal(env.CACHE.store.size, 1);
  } finally { origin.restore(); }
});

test("repomd.xml, signatures and keys pass through and are never stored", async () => {
  const env = { CACHE: fakeR2() }; const origin = withOrigin(() => new Response("<repomd/>", { status: 200 }));
  try {
    for (const p of ["/rolling/x86_64/repodata/repomd.xml", "/rolling/x86_64/repodata/repomd.xml.asc", "/keys/RPM-GPG-KEY-smechos-dev"]) {
      await worker.fetch(new Request("https://rpm.smechlabs.org" + p), env);
      await worker.fetch(new Request("https://rpm.smechlabs.org" + p), env);
    }
    assert.equal(env.CACHE.store.size, 0);
    assert.equal(origin.calls.length, 6, "every request reaches the origin");
  } finally { origin.restore(); }
});

test("404 and errors from the origin are passed on and not stored", async () => {
  const env = { CACHE: fakeR2() }; const origin = withOrigin(() => new Response("not found", { status: 404 }));
  try {
    const r = await worker.fetch(new Request(PKG), env);
    assert.equal(r.status, 404); assert.equal(env.CACHE.store.size, 0);
  } finally { origin.restore(); }
});

test("withdrawing a package: delete it from R2 and the origin, and it is gone", async () => {
  const env = { CACHE: fakeR2() }; let present = true;
  const origin = withOrigin(() => present ? rpmResponse() : new Response("gone", { status: 404 }));
  try {
    await (await worker.fetch(new Request(PKG), env)).arrayBuffer();
    assert.equal((await worker.fetch(new Request(PKG), env)).status, 200);
    present = false; await env.CACHE.delete("v1/rolling/x86_64/Packages/s/smechos-test-1.0-1.smech1.noarch.rpm");
    assert.equal((await worker.fetch(new Request(PKG), env)).status, 404);
  } finally { origin.restore(); }
});

test("unknown length is served but not stored; other methods are refused", async () => {
  const env = { CACHE: fakeR2() };
  const origin = withOrigin(() => new Response(body, { status: 200 })); // no Content-Length
  try {
    const r = await worker.fetch(new Request(PKG), env);
    assert.equal(r.status, 200); assert.equal(env.CACHE.store.size, 0);
    assert.equal((await worker.fetch(new Request(PKG, { method: "POST", body: "x" }), env)).status, 405);
    assert.equal((await worker.fetch(new Request(PKG, { method: "PUT", body: "x" }), env)).status, 405);
  } finally { origin.restore(); }
  assert.ok(MAX_OBJECT > 1024 * 1024 * 1024);
});
