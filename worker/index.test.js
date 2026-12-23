import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import worker, { syncRepo, syncAll, parseRepomd, parsePrimary } from "./index.js";

globalThis.FixedLengthStream = class {
  constructor(length) { this.length = length; const ts = new TransformStream(); this.readable = ts.readable; this.writable = ts.writable; }
};
const sha = (b) => createHash("sha256").update(b).digest("hex");

// --- a tiny repository: two packages, gzip metadata, a signature
function makeRepo(repo, packages, { corrupt, plainNames } = {}) {
  const files = new Map();
  const entries = packages.map((p) => {
    const bytes = new TextEncoder().encode(p.content);
    files.set(`${repo}/Packages/${p.name[0]}/${p.name}.rpm`, corrupt === p.name ? new TextEncoder().encode("tampered!") : bytes);
    return `<package type="rpm"><name>${p.name}</name><checksum type="sha256" pkgid="YES">${sha(bytes)}</checksum><size package="${bytes.length}" installed="1" archive="1"/><location href="Packages/${p.name[0]}/${p.name}.rpm"/></package>`;
  });
  const primary = gzipSync(`<?xml version="1.0"?><metadata packages="${packages.length}">${entries.join("")}</metadata>`);
  const other = gzipSync("<otherdata/>");
  const pName = plainNames ? "repodata/primary.xml.gz" : `repodata/${sha(primary)}-primary.xml.gz`, oName = plainNames ? "repodata/other.xml.gz" : `repodata/${sha(other)}-other.xml.gz`;
  files.set(`${repo}/${pName}`, primary); files.set(`${repo}/${oName}`, other);
  const repomd = `<repomd><revision>1</revision><data type="primary"><checksum type="sha256">${sha(primary)}</checksum><open-checksum type="sha256">0000</open-checksum><location href="${pName}"/></data><data type="other"><checksum type="sha256">${sha(other)}</checksum><location href="${oName}"/></data></repomd>`;
  files.set(`${repo}/repodata/repomd.xml`, new TextEncoder().encode(repomd));
  files.set(`${repo}/repodata/repomd.xml.asc`, new TextEncoder().encode("-----BEGIN PGP SIGNATURE-----"));
  return files;
}

function fakeR2() {
  const store = new Map(); const log = [];
  const objectOf = (key, bytes) => ({ key, size: bytes.length, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), body: new Response(bytes).body });
  return {
    store, log,
    async list({ prefix = "", cursor } = {}) {
      const all = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const at = Number(cursor || 0), end = at + 2;   // tiny pages, so paging is exercised
      return { objects: all.slice(at, end).map((key) => ({ key })), truncated: end < all.length, cursor: String(end) };
    },
    async head(key) { return store.has(key) ? objectOf(key, store.get(key)) : null; },
    async get(key) { return store.has(key) ? objectOf(key, store.get(key)) : null; },
    async put(key, value, opts) {
      const bytes = value instanceof ArrayBuffer || ArrayBuffer.isView(value) ? new Uint8Array(value) : new Uint8Array(await new Response(value).arrayBuffer());
      if (opts?.sha256 && sha(bytes) !== opts.sha256) throw new Error("R2: sha256 mismatch");
      store.set(key, bytes); log.push(key);
    },
  };
}

function withOrigin(files, hits = []) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init?.headers?.["X-Origin-Token"] !== "secret") return new Response("forbidden", { status: 403 });
    const path = new URL(url).pathname.slice(1); hits.push(path);
    const f = files.get(path);
    return f ? new Response(f, { status: 200, headers: { "Content-Length": String(f.length), "Content-Type": "application/octet-stream" } }) : new Response("nf", { status: 404 });
  };
  return () => { globalThis.fetch = original; };
}
const ENV = (extra = {}) => ({ ORIGIN: "https://origin.test", ORIGIN_TOKEN: "secret", REPOS: "rolling/x86_64", MIRROR: fakeR2(), ...extra });
const PK = [{ name: "alpha-1-1.noarch", content: "AAAA" }, { name: "beta-2-1.noarch", content: "BBBBBB" }];

test("parsers read repomd.xml and primary.xml", () => {
  const files = makeRepo("r", PK);
  const e = parseRepomd(new TextDecoder().decode(files.get("r/repodata/repomd.xml")));
  assert.deepEqual(e.map((x) => x.type), ["primary", "other"]);
  assert.equal(e[0].algo, "sha256");
  const prim = parsePrimary("<package type=\"rpm\"><checksum type=\"sha256\" pkgid=\"YES\">" + "a".repeat(64) + "</checksum><size package=\"7\"/><location href=\"Packages/a/x.rpm\"/></package>");
  assert.deepEqual(prim, [{ href: "Packages/a/x.rpm", sha256: "a".repeat(64), size: 7 }]);
});

test("a first sync copies everything and writes repomd.xml last", async () => {
  const env = ENV(); const restore = withOrigin(makeRepo("rolling/x86_64", PK));
  try {
    const s = await syncRepo(env, "rolling/x86_64");
    assert.equal(s.error, null); assert.equal(s.published, true); assert.equal(s.copied, 4);
    const last = env.MIRROR.log.at(-1); assert.equal(last, "rolling/x86_64/repodata/repomd.xml");
    assert.ok(env.MIRROR.log.indexOf("rolling/x86_64/repodata/repomd.xml.asc") < env.MIRROR.log.length - 1);
    assert.ok(env.MIRROR.store.has("rolling/x86_64/Packages/a/alpha-1-1.noarch.rpm"));
    assert.ok(env.MIRROR.log.slice(0, -2).every((k) => !k.endsWith("repomd.xml")), "no repomd before the files it refers to");
  } finally { restore(); }
});

test("an unchanged repository costs one request and writes nothing", async () => {
  const env = ENV(); const hits = []; const restore = withOrigin(makeRepo("rolling/x86_64", PK), hits);
  try {
    await syncRepo(env, "rolling/x86_64");
    const writes = env.MIRROR.log.length; hits.length = 0;
    const s = await syncRepo(env, "rolling/x86_64");
    assert.equal(s.complete, true); assert.equal(s.published, false);
    assert.equal(env.MIRROR.log.length, writes); assert.equal(hits.length, 1);
  } finally { restore(); }
});

test("a new package only copies what is new", async () => {
  const env = ENV(); let restore = withOrigin(makeRepo("rolling/x86_64", PK));
  try {
    await syncRepo(env, "rolling/x86_64"); restore();
    const hits = []; restore = withOrigin(makeRepo("rolling/x86_64", [...PK, { name: "gamma-3-1.noarch", content: "CCC" }]), hits);
    const s = await syncRepo(env, "rolling/x86_64");
    assert.equal(s.published, true);
    assert.ok(!hits.some((h) => h.includes("alpha") || h.includes("beta")), "old packages are not fetched again: " + hits);
    assert.ok(env.MIRROR.store.has("rolling/x86_64/Packages/g/gamma-3-1.noarch.rpm"));
  } finally { restore(); }
});

test("a package that fails its checksum stops the run and repomd.xml is not published", async () => {
  const env = ENV(); const restore = withOrigin(makeRepo("rolling/x86_64", PK, { corrupt: "beta-2-1.noarch" }));
  try {
    const s = await syncRepo(env, "rolling/x86_64");
    assert.equal(s.published, false); assert.match(s.error, /mismatch|sha256/i);
    assert.ok(!env.MIRROR.store.has("rolling/x86_64/repodata/repomd.xml"));
    assert.ok(!env.MIRROR.store.has("rolling/x86_64/Packages/b/beta-2-1.noarch.rpm"), "the bad object is not stored");
  } finally { restore(); }
});

test("a run that is out of requests resumes on the next run and publishes at the end", async () => {
  const env = ENV(); const restore = withOrigin(makeRepo("rolling/x86_64", PK));
  try {
    const first = await syncRepo(env, "rolling/x86_64", 4);
    assert.equal(first.published, false); assert.match(first.error, /next run/);
    assert.ok(!env.MIRROR.store.has("rolling/x86_64/repodata/repomd.xml"));
    const second = await syncRepo(env, "rolling/x86_64", 45);
    assert.equal(second.published, true); assert.equal(second.error, null);
    assert.ok(second.skipped >= 1, "what the first run stored is not fetched again");
  } finally { restore(); }
});

test("metadata that is not gzip is refused with a clear message; a missing repomd is an error", async () => {
  const env = ENV(); const files = makeRepo("rolling/x86_64", PK);
  const text = new TextDecoder().decode(files.get("rolling/x86_64/repodata/repomd.xml")).replace(/-primary\.xml\.gz/, "-primary.xml.zst");
  files.set("rolling/x86_64/repodata/repomd.xml", new TextEncoder().encode(text));
  files.set("rolling/x86_64/" + /href="([^"]*primary[^"]*)"/.exec(text)[1], new Uint8Array([1, 2, 3]));
  let restore = withOrigin(files);
  try {
    const s = await syncRepo(env, "rolling/x86_64"); assert.equal(s.published, false);
    assert.ok(s.error); restore();
    restore = withOrigin(new Map());
    assert.match((await syncRepo(ENV(), "rolling/x86_64")).error, /404/);
  } finally { restore(); }
});

test("syncAll runs every configured repository; the Worker has no HTTP entry point", async () => {
  const files = new Map([...makeRepo("rolling/x86_64", PK), ...makeRepo("rolling-testing/x86_64", PK)]);
  const env = ENV({ REPOS: "rolling/x86_64, rolling-testing/x86_64" }); const restore = withOrigin(files);
  try {
    const r = await syncAll(env);
    assert.deepEqual(r.map((x) => x.published), [true, true]);
    assert.equal(worker.fetch, undefined);
    assert.equal(typeof worker.scheduled, "function");
  } finally { restore(); }
});

test("metadata without a checksum in its name (Pulp) is copied again when the repository changes", async () => {
  const env = ENV(); let restore = withOrigin(makeRepo("rolling/x86_64", PK, { plainNames: true }));
  try {
    await syncRepo(env, "rolling/x86_64"); restore();
    const before = sha(env.MIRROR.store.get("rolling/x86_64/repodata/primary.xml.gz"));
    restore = withOrigin(makeRepo("rolling/x86_64", [...PK, { name: "gamma-3-1.noarch", content: "CCC" }], { plainNames: true }));
    const s = await syncRepo(env, "rolling/x86_64");
    assert.equal(s.published, true); assert.equal(s.error, null);
    assert.notEqual(sha(env.MIRROR.store.get("rolling/x86_64/repodata/primary.xml.gz")), before, "primary.xml.gz was refreshed, not skipped");
    assert.ok(env.MIRROR.store.has("rolling/x86_64/Packages/g/gamma-3-1.noarch.rpm"));
  } finally { restore(); }
});

test("the origin shared secret is sent, and a wrong one fails cleanly", async () => {
  const restore = withOrigin(makeRepo("rolling/x86_64", PK));
  try {
    assert.match((await syncRepo(ENV({ ORIGIN_TOKEN: "wrong" }), "rolling/x86_64")).error, /403/);
  } finally { restore(); }
});
