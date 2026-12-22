#!/usr/bin/env python3
"""Submit a build plan (plan.py output) to Copr wave by wave.

A wave is submitted completely; the next wave starts only when every build of the wave has
finished (succeeded or failed). Failures are logged and do not stop the run; they are
superseded later by a fixed recipe. Resumable: packages that already succeeded in the
project are skipped.

usage: [REBUILD_BEFORE=<build id>] drive.py <plan.json> <wave-from> <wave-to> [copr-project] [--which base|kde]
"""
import json, os, re, subprocess, sys, tempfile, time, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
OVERLAY = "https://github.com/Smech-Labs/smechos-rpm-recipes.git"
UPSTREAM = "https://github.com/Smech-Labs/smechos-rpm-recipes-upstream-rebuild.git"
OVERLAY_DIR = os.path.join(HERE, "..", "..", "smechos-rpm-recipes")
DONE = ("succeeded", "failed", "canceled", "skipped", "forked")

def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)

def project_builds(owner, proj):
    out, off = [], 0
    while True:
        url = ("https://copr.fedorainfracloud.org/api_3/build/list/?ownername=%s&projectname=%s&limit=100&offset=%d"
               % (owner, proj, off))
        d = json.load(urllib.request.urlopen(url))
        items = d.get("items", [])
        out += items
        if len(items) < 100: return out
        off += 100

def submit(pkg, project):
    repo = OVERLAY if os.path.exists(os.path.join(OVERLAY_DIR, "packages", pkg, pkg + ".spec")) else UPSTREAM
    tpl = open(os.path.join(HERE, "srpm-script.sh")).read()
    for k, v in (("@REPO@", repo), ("@BRANCH@", "rolling-testing"), ("@PKG@", pkg), ("@LOOKASIDE_NAME@", pkg)):
        tpl = tpl.replace(k, v)
    with tempfile.NamedTemporaryFile("w", suffix=".sh", delete=False) as f:
        f.write(tpl); path = f.name
    try:
        r = subprocess.run(["copr-cli", "buildcustom", "--nowait", "--background", "--script", path,
                            "--script-chroot", "fedora-latest-x86_64",
                            "--script-builddeps", "git curl rpm-build coreutils",
                            "--script-resultdir", "out", "--timeout", "108000", project], capture_output=True, text=True)
    finally:
        os.unlink(path)
    m = re.search(r"Created builds: (\d+)", r.stdout)
    if not m:
        log("SUBMIT FAILED", pkg, (r.stdout + r.stderr).strip()[-200:])
        return None
    return int(m.group(1))

def gate(owner, proj, build_id, pkg):
    """Wait for one test build and check that its RPMs carry the .smech1 dist tag."""
    log("gate: waiting for test build", build_id)
    while True:
        st = {b["id"]: b["state"] for b in project_builds(owner, proj)}.get(build_id)
        if st in DONE: break
        time.sleep(120)
    if st != "succeeded":
        log("gate: test build", st, "- stopping"); sys.exit(3)
    url = ("https://download.copr.fedorainfracloud.org/results/%s/%s/fedora-rawhide-x86_64/%08d-%s/" % (owner, proj, build_id, pkg))
    import gzip
    page = gzip.decompress(urllib.request.urlopen(url + "builder-live.log.gz").read()).decode(errors="replace")
    if ".smech1.x86_64.rpm" not in page:
        log("gate: no .smech1 in", url, "- stopping"); sys.exit(4)
    log("gate: ok, dist tag is .smech1")

def main():
    plan = json.load(open(sys.argv[1]))
    lo, hi = int(sys.argv[2]), int(sys.argv[3])
    project = sys.argv[4] if len(sys.argv) > 4 and not sys.argv[4].startswith("--") else "smech/smechos-rolling-testing"
    owner, proj = project.split("/")
    waves = plan["waves"]
    if os.environ.get("GATE_BUILD"):
        gate(owner, proj, int(os.environ["GATE_BUILD"]), os.environ.get("GATE_PKG", "bash"))
    for n in range(lo, min(hi, len(waves) - 1) + 1):
        # REBUILD_BEFORE=<build id>: succeeded builds with a lower id do not count, so they are built again
        # (used for builds made before the honest-changelog fix in srpm-script.sh).
        cutoff = int(os.environ.get("REBUILD_BEFORE", "0"))
        have = {b["source_package"]["name"] for b in project_builds(owner, proj)
                if b["state"] == "succeeded" and b.get("source_package") and b["id"] >= cutoff}
        # Builds already in flight (an earlier run of the driver submitted them) are waited for, not submitted again.
        ACTIVE = ("pending", "starting", "running", "importing", "waiting", "forked")
        inflight = {b["id"]: b["source_package"]["name"] for b in project_builds(owner, proj)
                    if b["state"] in ACTIVE and b.get("source_package") and b["source_package"]["name"] in waves[n]}
        busy = set(inflight.values())
        todo = [p for p in waves[n] if p not in have and p not in busy]
        log("wave", n, "packages", len(waves[n]), "to build", len(todo), "already running", len(inflight))
        ids = dict(inflight)
        for p in todo:
            b = submit(p, project)
            if b: ids[b] = p
        log("wave", n, "submitted", len(ids))
        while ids:
            time.sleep(180)
            states = {b["id"]: b["state"] for b in project_builds(owner, proj) if b["id"] in ids}
            for b, s in states.items():
                if s in DONE:
                    log("  ", ids[b], s, b)
                    del ids[b]
            log("wave", n, "still running", len(ids))
        log("wave", n, "finished")

if __name__ == "__main__":
    main()
