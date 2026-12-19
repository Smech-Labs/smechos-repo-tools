#!/usr/bin/env python3
"""Runs INSIDE the Pulp container: pull a Copr project's repository into rolling-testing-x86_64.

Creates (or updates) an RPM remote that points at the Copr results, then starts an additive sync into the
repository. Additive means nothing already in the repository is removed. The sync runs as a Pulp task and can
take a long time; this script prints the task and returns. Password on stdin.
usage: pulp-sync-copr.py <copr-owner/project> [repo-name]
"""
import base64, json, sys, urllib.request

PW = sys.stdin.readline().strip()
AUTH = "Basic " + base64.b64encode(("admin:" + PW).encode()).decode()
project = sys.argv[1]
repo_name = sys.argv[2] if len(sys.argv) > 2 else "rolling-testing-x86_64"
url = "https://download.copr.fedorainfracloud.org/results/%s/fedora-rawhide-x86_64/" % project
remote_name = "copr-" + project.replace("/", "-")


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request("http://localhost:80" + path, data=data, method=method,
                               headers={"Authorization": AUTH, "Content-Type": "application/json"})
    with urllib.request.urlopen(r, timeout=120) as resp:
        raw = resp.read()
        return json.loads(raw) if raw else {}


found = call("GET", "/pulp/api/v3/remotes/rpm/rpm/?name=" + remote_name)["results"]
body = {"name": remote_name, "url": url, "policy": "immediate", "download_concurrency": 4}
if found:
    call("PATCH", found[0]["pulp_href"], body)
    remote = found[0]["pulp_href"]
else:
    remote = call("POST", "/pulp/api/v3/remotes/rpm/rpm/", body)["pulp_href"]
repo = call("GET", "/pulp/api/v3/repositories/rpm/rpm/?name=" + repo_name)["results"][0]
task = call("POST", repo["pulp_href"] + "sync/", {"remote": remote, "sync_policy": "additive", "skip_types": ["srpm"]})
print("remote", remote_name, "->", repo_name)
print("sync task:", task["task"])
