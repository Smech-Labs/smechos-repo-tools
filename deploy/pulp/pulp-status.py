#!/usr/bin/env python3
"""Runs INSIDE the Pulp container: per repository, the latest version, how many packages it holds, and the latest
publication. Password on stdin."""
import base64, json, sys, urllib.request

PW = sys.stdin.readline().strip()
AUTH = "Basic " + base64.b64encode(("admin:" + PW).encode()).decode()


def get(path):
    r = urllib.request.Request("http://localhost:80" + path, headers={"Authorization": AUTH})
    with urllib.request.urlopen(r, timeout=60) as resp:
        return json.loads(resp.read())


for repo in get("/pulp/api/v3/repositories/rpm/rpm/")["results"]:
    v = get(repo["latest_version_href"])
    n = v["content_summary"]["present"].get("rpm.package", {}).get("count", 0)
    pubs = get("/pulp/api/v3/publications/rpm/rpm/?repository_version=%s" % repo["latest_version_href"])["results"]
    print("%-32s version %s  packages %s  publications for it: %d" % (repo["name"], v["number"], n, len(pubs)))
