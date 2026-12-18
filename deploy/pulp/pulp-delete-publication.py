#!/usr/bin/env python3
"""Runs INSIDE the Pulp container: deletes the publications of a repository that are NOT its latest one. Used to
test whether old publications still serve their files. Password on stdin. Usage: pulp-delete-publication.py <name>"""
import base64, json, sys, time, urllib.request

PW = sys.stdin.readline().strip()
AUTH = "Basic " + base64.b64encode(("admin:" + PW).encode()).decode()


def call(method, path):
    r = urllib.request.Request(path if path.startswith("http") else "http://localhost:80" + path, method=method, headers={"Authorization": AUTH})
    with urllib.request.urlopen(r, timeout=60) as resp:
        t = resp.read()
        return json.loads(t) if t else {}


repo = call("GET", "/pulp/api/v3/repositories/rpm/rpm/?name=%s" % sys.argv[1])["results"][0]
pubs = call("GET", "/pulp/api/v3/publications/rpm/rpm/?repository=%s&ordering=-pulp_created" % repo["pulp_href"])["results"]
for p in pubs[1:]:
    t = call("DELETE", p["pulp_href"])
    state = "deleted"
    if isinstance(t, dict) and t.get("task"):
        for _ in range(60):
            s = call("GET", t["task"])
            state = s["state"]
            if state in ("completed", "failed", "canceled"):
                break
            time.sleep(1)
    print("deleted old publication", p["pulp_href"].rstrip("/").rsplit("/", 1)[-1][:8], state)
print("kept the latest publication")
