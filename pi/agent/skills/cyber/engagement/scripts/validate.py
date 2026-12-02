#!/usr/bin/env python3
"""Validate an engagement.yaml without rendering anything.

usage: validate.py <path/to/engagement.yaml>
exit: 0 valid, 1 invalid, 3 refused (engagement folder inside the pi-config repo)
"""
from __future__ import annotations

import sys
from pathlib import Path

from engagement_manifest import ManifestError, inside_repo, load_manifest


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 1:
        print(__doc__, file=sys.stderr)
        return 2
    manifest = Path(args[0]).expanduser().resolve()
    if inside_repo(manifest.parent):
        print("validate: refusing: the engagement folder is inside the pi-config repo.", file=sys.stderr)
        return 3
    try:
        m, digest = load_manifest(manifest)
    except ManifestError as e:
        print(f"validate: INVALID ({manifest}):\n{e}", file=sys.stderr)
        return 1
    s = m["scope"]
    print(
        f"validate: OK {m['program']['name']} sha256={digest[:12]} "
        f"web={len(s['web'])} backend={len(s['backend']['hosts'])} deny={len(s['deny'])} "
        f"android={len(s['android'])} ios={len(s['ios'])} "
        f"autonomous={m['rules']['autonomous']} rps={m['rules']['rate_limit_rps']:g}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
