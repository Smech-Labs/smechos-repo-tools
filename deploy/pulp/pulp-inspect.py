#!/usr/bin/env python3
"""Runs INSIDE the Pulp container: what a distribution serves (repository or pinned publication) and the publications
that exist for its repository. Password on stdin. Usage: pulp-inspect.py <name>"""
import base64, json, sys, urllib.request

PW = sys.stdin.readline().strip()
AUTH = "Basic " + base64.b64encode(("admin:" + PW).encode()).decode()


def get(path):
    r = urllib.request.Request(path if path.startswith("http") else "http://localhost:80" + path, headers={"Authorization": AUTH})
    with urllib.request.urlopen(r, timeout=60) as resp:
        return json.loads(resp.read())


name = sys.argv[1]
d = get("/pulp/api/v3/distributions/rpm/rpm/?name=%s" % name)["results"][0]
print("distribution", d["name"], "base_path", d["base_path"])
print("  repository :", d.get("repository"))
print("  publication:", d.get("publication"))
repo = get("/pulp/api/v3/repositories/rpm/rpm/?name=%s" % name)["results"][0]
print("repository versions: latest", repo["latest_version_href"].rstrip("/").rsplit("/", 1)[-1], "| retain_repo_versions", repo.get("retain_repo_versions"))
for p in get("/pulp/api/v3/publications/rpm/rpm/?repository=%s&ordering=-pulp_created" % repo["pulp_href"])["results"]:
    print("  publication", p["pulp_href"].rstrip("/").rsplit("/", 1)[-1][:8], "created", p["pulp_created"][:19], "repository_version", p["repository_version"].rstrip("/").rsplit("/", 1)[-1])
