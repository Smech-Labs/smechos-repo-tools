#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Record Fedora's release number for recipes that use %autorelease.

rpmautospec counts commits in dist-git, which the recipe repositories do not carry, so %autorelease would give 1 and the
rebuild would sort below Fedora's package.  This writes FEDORA-RELEASE ("<version> <number>") next to such specs, from
Fedora's source repository metadata; srpm-script.sh passes the number on to the macro.

usage: pin-release.py <fedora-sources.txt> <recipes-dir>...
fedora-sources.txt: "name version release" per line (dnf repoquery of Fedora's source repository).
"""
import collections
import pathlib
import re
import sys

AUTO = re.compile(r"^Release\s*:.*%(?:\{\??)?autorelease\b(.*)$", re.M)


def main():
    fedora = {}
    for line in open(sys.argv[1]):
        f = line.split()
        if len(f) == 3:
            fedora[f[0]] = (f[1], f[2])
    count = collections.Counter()
    for root in sys.argv[2:]:
        for spec in sorted(pathlib.Path(root).glob("packages/*/*.spec")):
            found = AUTO.search(spec.read_text(errors="replace"))
            if not found:
                continue
            name = spec.parent.name
            if name not in fedora:
                count["no Fedora package of that name"] += 1
                continue
            version, release = fedora[name]
            number = re.match(r"\d+", release)
            if not number:
                count["Fedora release does not start with a number"] += 1
                print(f"{name}: release {release}", file=sys.stderr)
                continue
            number = int(number.group())
            base = re.search(r"-b\s*(\d+)", found.group(1))
            if base:
                number = max(1, number - int(base.group(1)) + 1)
            (spec.parent / "FEDORA-RELEASE").write_text(f"{version} {number}\n", newline="\n")
            count["pinned"] += 1
            count["of which above 1"] += number > 1
    print(dict(count))


if __name__ == "__main__":
    main()
