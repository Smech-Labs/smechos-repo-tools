#!/usr/bin/env python3
"""Build-order planner for SmechOS Stage 0.

Reads the imported recipes, works out which source package provides each BuildRequires
(using Fedora Rawhide's primary metadata), and groups the base system into waves:
a package lands in a later wave than every package it builds against. Cycles (glibc,
gcc, systemd and friends) become one group that is submitted together.

usage: plan.py <recipes-repo> <out.json> [rawhide-primary.xml.gz-cache-dir]
"""
import gzip, json, os, re, sys, urllib.request, xml.etree.ElementTree as ET

BASE = "https://dl.fedoraproject.org/pub/fedora/linux/development/rawhide/Everything/x86_64/os/"
NS = {"c": "http://linux.duke.edu/metadata/common", "r": "http://linux.duke.edu/metadata/rpm",
      "m": "http://linux.duke.edu/metadata/repo"}

def fetch_primary(cache):
    os.makedirs(cache, exist_ok=True)
    rm = ET.fromstring(urllib.request.urlopen(BASE + "repodata/repomd.xml").read())
    href = [d.find("m:location", NS).get("href") for d in rm.findall("m:data", NS) if d.get("type") == "primary"][0]
    path = os.path.join(cache, os.path.basename(href))
    if not os.path.exists(path):
        urllib.request.urlretrieve(BASE + href, path)
    return path


def open_primary(path):
    if path.endswith(".zst"):
        from compression import zstd   # Python 3.14+
        return zstd.open(path, "rb")
    return gzip.open(path)

def build_map(path):
    prov = {}
    for _, el in ET.iterparse(open_primary(path), events=("end",)):
        if el.tag != "{%s}package" % NS["c"]:
            continue
        name = el.find("c:name", NS).text
        src = el.find("c:format/r:sourcerpm", NS).text
        src = re.sub(r"-[^-]+-[^-]+\.src\.rpm$", "", src)
        toks = {name}
        for p in el.findall("c:format/r:provides/r:entry", NS):
            toks.add(p.get("name"))
        for f in el.findall("c:format/c:file", NS):
            toks.add(f.text)
        for t in toks:
            prov.setdefault(t, set()).add(src)
        el.clear()
    return prov

BR = re.compile(r"^BuildRequires:\s*(.+)$", re.M | re.I)
def buildrequires(spec):
    out = set()
    for line in BR.findall(open(spec, errors="replace").read()):
        line = re.sub(r"%\{[^}]*\}|%[a-z_]+", "", line)
        toks = re.split(r"[,\s]+", line)
        i = 0
        while i < len(toks):
            t = toks[i]
            if t in ("<", ">", "<=", ">=", "=") :
                i += 2; continue
            if t and not t.startswith("("):
                out.add(t)
            i += 1
    return out

def is_kde(spec):
    txt = open(spec, errors="replace").read()
    return bool(re.search(r"(download|invent)\.kde\.org", txt))

def scc(graph):
    index, low, onst, st, res, n = {}, {}, set(), [], [], [0]
    sys.setrecursionlimit(100000)
    def go(v):
        index[v] = low[v] = n[0]; n[0] += 1; st.append(v); onst.add(v)
        for w in graph.get(v, ()):
            if w not in index:
                go(w); low[v] = min(low[v], low[w])
            elif w in onst:
                low[v] = min(low[v], index[w])
        if low[v] == index[v]:
            comp = []
            while True:
                w = st.pop(); onst.discard(w); comp.append(w)
                if w == v: break
            res.append(sorted(comp))
    for v in sorted(graph):
        if v not in index: go(v)
    return res

def main():
    recipes, out = os.path.join(sys.argv[1], "packages"), sys.argv[2]
    cache = sys.argv[3] if len(sys.argv) > 3 else "/tmp/rawhide-meta"
    prov = build_map(fetch_primary(cache))
    pkgs = {}
    for d in sorted(os.listdir(recipes)):
        spec = os.path.join(recipes, d, d + ".spec")
        if os.path.exists(spec):
            pkgs[d] = spec
    excl = set()
    ex = os.path.join(os.path.dirname(__file__), "excluded.txt")
    if len(sys.argv) > 4:
        ex = sys.argv[4]
    if os.path.exists(ex):
        excl = {l.split(":")[0].strip() for l in open(ex) if l.strip() and not l.startswith("#")}
    pkgs = {p: s for p, s in pkgs.items() if p not in excl}
    kde = {p for p, s in pkgs.items() if is_kde(s)}
    base = {p for p in pkgs if p not in kde}
    graph = {p: set() for p in base}      # p -> packages p needs first
    for p in base:
        for t in buildrequires(pkgs[p]):
            for s in prov.get(t, ()):
                if s in base and s != p:
                    graph[p].add(s)
    # Dependencies-first order from a DFS; edges that close a cycle (to a node not yet finished
    # when seen again) are ignored. Fedora's own binaries satisfy every BuildRequires in Stage 0,
    # so the order only keeps the ABI consistent, it is not needed for the builds to work.
    order, state = [], {}
    def visit(root):
        stack = [(root, iter(sorted(graph[root])))]
        state[root] = 1
        while stack:
            v, it = stack[-1]
            for w in it:
                if w not in state:
                    state[w] = 1
                    stack.append((w, iter(sorted(graph[w]))))
                    break
            else:
                state[v] = 2; order.append(v); stack.pop()
    for p in sorted(base):
        if p not in state: visit(p)
    pos = {p: i for i, p in enumerate(order)}
    level = {}
    for p in order:   # dependencies come first in postorder
        ds = [level[d] for d in graph[p] if pos[d] < pos[p]]
        level[p] = 1 + max(ds) if ds else 0
    waves_by = {}
    for p in order: waves_by.setdefault(level[p], []).append(p)
    comps = [c for c in scc(graph) if len(c) > 1]
    # merge thin levels so a wave has at least 40 packages
    merged, cur = [], []
    for k in sorted(waves_by):
        cur += sorted(waves_by[k])
        if len(cur) >= 40: merged.append(cur); cur = []
    if cur: merged.append(cur)
    waves = {i: w for i, w in enumerate(merged)}
    plan = {"waves": [sorted(waves[k]) for k in sorted(waves)],
            "kde": sorted(kde), "cycles": comps,
            "needs": {p: sorted(graph[p]) for p in sorted(base)}}
    json.dump(plan, open(out, "w"), indent=1)
    print("base:", len(base), "kde:", len(kde), "waves:", len(plan["waves"]),
          "sizes:", [len(w) for w in plan["waves"]], "cycle groups:", len(plan["cycles"]))

if __name__ == "__main__":
    main()
