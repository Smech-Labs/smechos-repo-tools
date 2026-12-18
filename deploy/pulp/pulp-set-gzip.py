#!/usr/bin/env python3
"""Runs INSIDE the Pulp container: make every RPM repository publish gzip metadata with sha256 checksums (the R2
filler Worker cannot read zstd), then publish the latest version of each so the change is live. Password on stdin."""
import base64, json, sys, time, urllib.request

PW = sys.stdin.readline().strip()
AUTH = "Basic " + base64.b64encode(("admin:" + PW).encode()).decode()


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request("http://localhost:80" + path, data=data, method=method,
                               headers={"Authorization": AUTH, "Content-Type": "application/json"})
    with urllib.request.urlopen(r, timeout=120) as resp:
        raw = resp.read()
        return json.loads(raw) if raw else {}


def wait(task_href):
    for _ in range(120):
        t = call("GET", task_href)
        if t["state"] in ("completed", "failed", "canceled"):
            return t
        time.sleep(1)
    raise SystemExit("task did not finish: " + task_href)


for repo in call("GET", "/pulp/api/v3/repositories/rpm/rpm/")["results"]:
    t = wait(call("PATCH", repo["pulp_href"], {"compression_type": "gz", "metadata_checksum_type": "sha256"})["task"])
    print("%-32s set gz/sha256: %s" % (repo["name"], t["state"]))
    if t["state"] != "completed":
        print("   error:", t.get("error")); continue
    t = wait(call("POST", "/pulp/api/v3/publications/rpm/rpm/", {"repository": repo["pulp_href"]})["task"])
    print("%-32s published:     %s" % (repo["name"], t["state"]))
    if t["state"] != "completed":
        print("   error:", t.get("error"))
