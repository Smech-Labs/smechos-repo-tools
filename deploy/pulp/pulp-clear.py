#!/usr/bin/env python3
"""Runs INSIDE the Pulp container. Removes every content unit from the named repositories (a new, empty repository
version; older versions stay for rollback). Password on stdin. Usage: pulp-clear.py <repository-name>..."""
import base64, json, sys, time, urllib.request, urllib.error

PW = sys.stdin.readline().strip()
AUTH = "Basic " + base64.b64encode(("admin:" + PW).encode()).decode()


def call(method, path, body=None):
    r = urllib.request.Request("http://localhost:80" + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                               headers={"Authorization": AUTH, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(r, timeout=60) as resp:
            t = resp.read()
            return json.loads(t) if t else {}
    except urllib.error.HTTPError as e:
        sys.exit("HTTP %s: %s" % (e.code, e.read().decode()[:300]))


for name in sys.argv[1:]:
    repo = call("GET", "/pulp/api/v3/repositories/rpm/rpm/?name=%s" % name)["results"][0]
    t = call("POST", repo["pulp_href"] + "modify/", {"remove_content_units": ["*"]})
    for _ in range(90):
        s = call("GET", t["task"])
        if s["state"] in ("completed", "failed", "canceled"):
            break
        time.sleep(2)
    print(name, s["state"])
