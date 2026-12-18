#!/usr/bin/env python3
"""Creates the SmechOS repositories and distributions in Pulp (idempotent). Runs INSIDE the Pulp container.
The admin password is read from standard input (first line), never from the command line."""
import base64, json, sys, time, urllib.request, urllib.error

BASE = "http://localhost:80"
PW = sys.stdin.readline().strip()
AUTH = "Basic " + base64.b64encode(("admin:" + PW).encode()).decode()


def call(method, path, body=None):
    url = path if path.startswith("http") else BASE + path
    req = urllib.request.Request(url, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": AUTH, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            raw = r.read()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        sys.exit("HTTP %s on %s %s: %s" % (e.code, method, path, e.read().decode()[:300]))


def wait(task_href):
    for _ in range(120):
        t = call("GET", task_href)
        if t["state"] in ("completed", "failed", "canceled"):
            if t["state"] != "completed":
                sys.exit("task %s ended %s: %s" % (task_href, t["state"], t.get("error")))
            return t
        time.sleep(2)
    sys.exit("task timed out: " + task_href)


BRANCHES = ["rolling", "rolling-testing", "rolling-nonfree", "rolling-testing-nonfree"]
ARCH = "x86_64"
for b in BRANCHES:
    name = "%s-%s" % (b, ARCH)
    found = call("GET", "/pulp/api/v3/repositories/rpm/rpm/?name=%s" % name)["results"]
    if found:
        repo = found[0]
    else:
        # autopublish: every new repository version is published and served right away
        repo = call("POST", "/pulp/api/v3/repositories/rpm/rpm/", {"name": name, "autopublish": True, "retain_repo_versions": 30})
    dist_found = call("GET", "/pulp/api/v3/distributions/rpm/rpm/?name=%s" % name)["results"]
    if not dist_found:
        t = call("POST", "/pulp/api/v3/distributions/rpm/rpm/", {"name": name, "base_path": "%s/%s" % (b, ARCH), "repository": repo["pulp_href"]})
        wait(t["task"])
    print("%-32s repository %s  ->  /%s/%s/" % (name, repo["pulp_href"].rsplit("/", 2)[-2][:8], b, ARCH))
print("done")
