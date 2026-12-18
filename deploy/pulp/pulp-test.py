#!/usr/bin/env python3
"""Runs INSIDE the Pulp container. Attaches the metadata signing service to the repositories, uploads a package to
rolling-testing, promotes it to rolling, and prints what is published. Password on stdin; argument: the rpm path."""
import base64, json, os, sys, time, urllib.request, urllib.error, uuid

BASE = "http://localhost:80"
PW = sys.stdin.readline().strip()
AUTH = "Basic " + base64.b64encode(("admin:" + PW).encode()).decode()


def req(method, path, body=None, headers=None, raw=None):
    url = path if path.startswith("http") else BASE + path
    h = {"Authorization": AUTH}
    if body is not None:
        h["Content-Type"] = "application/json"
    if headers:
        h.update(headers)
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    r = urllib.request.Request(url, method=method, data=data, headers=h)
    try:
        with urllib.request.urlopen(r, timeout=120) as resp:
            t = resp.read()
            return json.loads(t) if t else {}
    except urllib.error.HTTPError as e:
        sys.exit("HTTP %s on %s %s: %s" % (e.code, method, path, e.read().decode()[:400]))


def wait(task_href):
    for _ in range(180):
        t = req("GET", task_href)
        if t["state"] in ("completed", "failed", "canceled"):
            if t["state"] != "completed":
                sys.exit("task ended %s: %s" % (t["state"], t.get("error")))
            return t
        time.sleep(2)
    sys.exit("task timed out")


def repo(name):
    return req("GET", "/pulp/api/v3/repositories/rpm/rpm/?name=%s" % name)["results"][0]


ss = req("GET", "/pulp/api/v3/signing-services/?name=smechos-metadata")["results"]
if not ss:
    sys.exit("signing service smechos-metadata is missing")
for b in ("rolling", "rolling-testing", "rolling-nonfree", "rolling-testing-nonfree"):
    r = repo(b + "-x86_64")
    if r.get("metadata_signing_service") != ss[0]["pulp_href"]:
        wait(req("PATCH", r["pulp_href"], {"metadata_signing_service": ss[0]["pulp_href"]})["task"])
print("signing service attached to the four repositories")

path = sys.argv[1]
testing, rolling = repo("rolling-testing-x86_64"), repo("rolling-x86_64")
# multipart upload by hand (standard library only)
boundary = uuid.uuid4().hex
fname = os.path.basename(path)
parts = []
parts.append(("--%s\r\nContent-Disposition: form-data; name=\"repository\"\r\n\r\n%s\r\n" % (boundary, testing["pulp_href"])).encode())
parts.append(("--%s\r\nContent-Disposition: form-data; name=\"file\"; filename=\"%s\"\r\nContent-Type: application/octet-stream\r\n\r\n" % (boundary, fname)).encode() + open(path, "rb").read() + b"\r\n")
parts.append(("--%s--\r\n" % boundary).encode())
t = req("POST", "/pulp/api/v3/content/rpm/packages/", raw=b"".join(parts), headers={"Content-Type": "multipart/form-data; boundary=" + boundary})
wait(t["task"])
print("uploaded", fname, "to rolling-testing-x86_64")
time.sleep(3)
pkgs = req("GET", "/pulp/api/v3/content/rpm/packages/?name=smechos-test")["results"]
print("package in Pulp:", pkgs[0]["name"], pkgs[0]["version"] + "-" + pkgs[0]["release"], pkgs[0]["arch"], "sha256", pkgs[0]["sha256"][:12])
# promotion: add the same content unit to rolling (no copy of the file, no rebuild)
wait(req("POST", rolling["pulp_href"] + "modify/", {"add_content_units": [pkgs[0]["pulp_href"]]})["task"])
print("promoted to rolling-x86_64 (same content unit, same bytes)")
for n in ("rolling-testing-x86_64", "rolling-x86_64"):
    r = repo(n)
    print(n, "latest version:", r["latest_version_href"].rstrip("/").rsplit("/", 1)[-1])
