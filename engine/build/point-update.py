#!/usr/bin/env python3
"""Move a prepared (patched, domain-substituted) Chromium tree to a later point release in place.

Only the files that have to change are touched, so the next ninja run stays incremental: files changed upstream between
the two tags (dawn and ffmpeg included), plus files of patches and substitution entries that changed. Each of those is
reset to the new release and gets its patch hunks and substitution again, in the order the tree was first prepared.
Other DEPS repositories that move are refused: sync a fresh tree for those.

  point-update.py <mac|win|linux> <src> <old-version> <new-version> --old <dir> [--uc-windows <old> <new>]

--old holds a copy of the patch sets and lists from before the pin moved: uc-patches/, mac-patches/,
domain_substitution.list. The new ones are read from engine/ungoogled-chromium-macos. --dry-run lists the files.
"""
import argparse
import filecmp
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ENGINE = Path(__file__).resolve().parent.parent
HM = ENGINE / "ungoogled-chromium-macos"
UC = HM / "ungoogled-chromium"
DEPS_REPOS = {"dawn_revision": "third_party/dawn", "ffmpeg_revision": "third_party/ffmpeg"}
IGNORED_DEPS = {"src_internal_revision"}
# What tooling/<platform>/prepare.sh applies on Windows and Linux.
DESKTOP_MELON = ["melon/0003", "melon/0006", "melon/0007", "melon/0008", "melon/0009", "melon/0012", "melon/0013",
                 "melon/0014", "melon/0015", "melon/0016", "0004", "0005", "0007"]
WIN_SKIPPED = ("windows-fix-building-gn", "windows-fix-building-with-rust", "windows-fix-unsupported-llvm-flags",
               "windows-fix-typescript-lib-dom", "windows-fix-complex-builtins", "windows-disable-rcpy",
               "windows-fix-rc")


def run(*args, cwd=None, **kw):
    return subprocess.run([str(a) for a in args], cwd=cwd, check=True, **kw)


def out(*args, cwd=None):
    return run(*args, cwd=cwd, capture_output=True, text=True).stdout


def series(patch_dir):
    lines = (Path(patch_dir) / "series").read_text().splitlines()
    return [line.split(" #")[0].strip() for line in lines if line.strip() and not line.startswith("#")]


def sections(patch):
    """Split a unified diff into (old path, new path, text), one per file."""
    lines = Path(patch).read_bytes().decode("utf-8", "surrogateescape").split("\n")
    found, i = [], 0
    while i < len(lines):
        if not (lines[i].startswith("--- ") and i + 1 < len(lines) and lines[i + 1].startswith("+++ ")):
            i += 1
            continue
        names = [lines[k][4:].split("\t")[0].strip() for k in (i, i + 1)]
        old, new = [None if n == "/dev/null" else n.split("/", 1)[1] for n in names]
        start, i = i, i + 2
        while i < len(lines) and lines[i].startswith("@@"):
            m = re.match(r"@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@", lines[i])
            minus, plus = int(m.group(1) or 1), int(m.group(2) or 1)
            i += 1
            while (minus > 0 or plus > 0) and i < len(lines):
                tag = lines[i][:1]
                if tag != "\\":
                    minus -= tag != "+"
                    plus -= tag != "-"
                i += 1
            while i < len(lines) and lines[i].startswith("\\"):
                i += 1
        found.append((old, new, "\n".join(lines[start:i]) + "\n"))
    return found


def paths_of(patch):
    return {p for old, new, _ in sections(patch) for p in (old, new) if p}


def owner(src, rel):
    """The git checkout that holds rel, and rel inside it."""
    for dep in DEPS_REPOS.values():
        if rel.startswith(dep + "/"):
            return src / dep, rel[len(dep) + 1:]
    d = (src / rel).parent
    while d != src and not (d / ".git").exists():
        d = d.parent
    return d, str((src / rel).relative_to(d))


def tracked(repo, rel):
    return subprocess.run(["git", "-C", str(repo), "ls-files", "--error-unmatch", "--", rel],
                          capture_output=True).returncode == 0


def deps_vars(src, rev):
    return dict(re.findall(r"^  '(\w+_revision)': '([0-9a-f]{40})'", out("git", "show", f"{rev}:DEPS", cwd=src), re.M))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("platform", choices=("mac", "win", "linux"))
    ap.add_argument("src", type=Path)
    ap.add_argument("old_version")
    ap.add_argument("new_version")
    ap.add_argument("--old", type=Path, required=True)
    ap.add_argument("--uc-windows", type=Path, nargs=2, metavar=("OLD", "NEW"))
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    src = a.src.resolve()
    if (a.platform == "win") != bool(a.uc_windows):
        sys.exit("--uc-windows goes with win")

    run("git", "fetch", "-q", "--depth", "1", "--no-tags", "origin",
        f"+refs/tags/{a.new_version}:refs/tags/{a.new_version}", cwd=src)
    old_deps, new_deps = deps_vars(src, a.old_version), deps_vars(src, a.new_version)
    moved = {k for k in old_deps.keys() | new_deps.keys() if old_deps.get(k) != new_deps.get(k)}
    unknown = moved - DEPS_REPOS.keys() - IGNORED_DEPS
    if unknown:
        sys.exit(f"DEPS moved repositories this script does not handle: {sorted(unknown)}")

    changed = set(out("git", "diff", "--no-renames", "--name-only", a.old_version, a.new_version, cwd=src).splitlines())
    for var in moved & DEPS_REPOS.keys():
        repo = src / DEPS_REPOS[var]
        run("git", "fetch", "-q", "--depth", "1", "origin", new_deps[var], cwd=repo)
        changed |= {f"{DEPS_REPOS[var]}/{f}" for f in out(
            "git", "diff", "--no-renames", "--name-only", old_deps[var], new_deps[var], cwd=repo).splitlines()}

    # Patch sets as (old dir, new dir): their series, in the order the tree gets them.
    uc = (a.old / "uc-patches", UC / "patches")
    mac = (a.old / "mac-patches", HM / "patches")
    sets = [uc] + ([mac] if a.platform == "mac" else []) + ([a.uc_windows] if a.uc_windows else [])
    for old_dir, new_dir in sets:
        old_names, new_names = series(old_dir), series(new_dir)
        for name in set(old_names) | set(new_names):
            o, n = Path(old_dir) / name, Path(new_dir) / name
            if name in old_names and name in new_names and filecmp.cmp(o, n, shallow=False):
                continue
            for p, present in ((o, name in old_names), (n, name in new_names)):
                if present:
                    changed |= paths_of(p)
    old_subs = set((a.old / "domain_substitution.list").read_text().split())
    new_subs = set((UC / "domain_substitution.list").read_text().split())
    changed |= old_subs ^ new_subs

    print(f"{len(changed)} files to redo")
    if a.dry_run:
        print("\n".join(sorted(changed)))
        return

    created = {new for d, _ in sets for name in series(d) for old, new, _ in sections(Path(d) / name) if old is None}
    for rel in sorted(changed):
        if not (src / rel).parent.exists():
            continue
        repo, inner = owner(src, rel)
        if tracked(repo, inner):
            run("git", "checkout", "-q", "HEAD", "--", inner, cwd=repo)
        elif rel in created and (src / rel).is_file():
            (src / rel).unlink()
    run("git", "checkout", "-q", a.new_version, cwd=src)
    for var in moved & DEPS_REPOS.keys():
        run("git", "checkout", "-q", new_deps[var], cwd=src / DEPS_REPOS[var])

    if a.platform == "mac":
        for rel in (UC / "pruning.list").read_text().split():
            if rel in changed and (src / rel).is_file():
                (src / rel).unlink()

    def apply(patch):
        text = "".join(t for old, new, t in sections(patch) if (new or old) in changed)
        if not text:
            return
        with tempfile.NamedTemporaryFile("wb", suffix=".patch") as f:
            f.write(text.encode("utf-8", "surrogateescape"))
            f.flush()
            print(f"* {Path(patch).name}", flush=True)
            run("patch", "-p1", "--ignore-whitespace", "--no-backup-if-mismatch", "--forward", "-d", src, "-i", f.name,
                stdin=subprocess.DEVNULL)

    melon = ENGINE / "patches"

    def numbered(prefix):
        return sorted(melon.glob(f"{prefix}-*.patch"))[0]

    before = [UC / "patches" / n for n in series(UC / "patches")]
    if a.platform == "mac":
        before += [HM / "patches" / n for n in series(HM / "patches")]
    # Melon keeps download quarantining (build/restore-quarantine.sh): leave the patch that removes it off.
    before = [p for p in before if p.name != "disable-download-quarantine.patch"]
    for patch in before:
        apply(patch)

    subs = [rel for rel in (UC / "domain_substitution.list").read_text().split()
            if rel in changed and (src / rel).is_file()]
    if subs:
        with tempfile.NamedTemporaryFile("w", suffix=".list") as f:
            f.write("\n".join(subs) + "\n")
            f.flush()
            run(sys.executable, UC / "utils" / "domain_substitution.py", "apply", "-r", UC / "domain_regex.list",
                "-f", f.name, src)

    if a.platform == "mac":
        after = sorted((melon / "melon").glob("*.patch")) + [numbered(f"000{n}") for n in (3, 4, 5, 6, 7)]
    else:
        after = [numbered(p) for p in DESKTOP_MELON]
        if a.platform == "win":
            win = Path(a.uc_windows[1])
            after += [win / n for n in series(win) if not any(s in n for s in WIN_SKIPPED)]
        # What tooling/<platform>/build.sh adds at build time.
        tools = ENGINE.parent / "tooling" / a.platform / "patches"
        after += sorted(tools.glob("*.patch")) + sorted((melon / "melon").glob("001[789]-*.patch"))
        after += sorted((melon / "melon").glob("002[1234]-*.patch"))
    for patch in after:
        apply(patch)

    run(sys.executable, src / "build/util/lastchange.py", "-o", src / "build/util/LASTCHANGE", cwd=src)
    run(sys.executable, src / "build/util/lastchange.py", "-m", "DAWN_COMMIT_HASH", "-s", src / "third_party/dawn",
        "--revision", src / "gpu/webgpu/DAWN_VERSION", "--header", src / "gpu/webgpu/dawn_commit_hash.h", cwd=src)
    print(f"{src} is at {a.new_version}")


if __name__ == "__main__":
    main()
