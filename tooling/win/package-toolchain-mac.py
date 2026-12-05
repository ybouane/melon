#!/usr/bin/env python3
"""Package the Windows toolchain zip on a Mac, without a Windows machine.

Same file layout and hash as depot_tools' win_toolchain/package_from_installed.py (x64 host tools; x64 target, plus the ARM64
files Chromium's gn insists on when the build machine is ARM64), from:
  --vs         a Visual Studio tree downloaded with msvc-wine's vsdownload.py (--dest, with --skip-patch)
  --debuggers  a "Debuggers" folder extracted from the SDK's debugging tools installers (repeatable)
  --out        where <hash>.zip is written

  python3 -I tooling/win/package-toolchain-mac.py --vs DIR --debuggers DIR --out DIR
"""
import argparse
import hashlib
import json
import os
import sys
import zipfile

SDK = "10.0.28000.0"
VS_VERSION = "2026"


def child(parent, name):
    """The entry of `parent` called `name`, whatever its case."""
    found = [e for e in os.listdir(parent) if e.lower() == name.lower()]
    if len(found) != 1:
        sys.exit(f"error: expected one '{name}' in {parent}, found {found}")
    return os.path.join(parent, found[0])


def find(root, path):
    for part in path.split("/"):
        root = child(root, part)
    return root


def walk(root):
    for base, _, names in os.walk(root):
        for name in names:
            full = os.path.join(base, name)
            yield full, os.path.relpath(full, root)


class Files:
    """Destination path -> source path or bytes. Windows ignores case, so two spellings are one file."""

    def __init__(self):
        self.entries = {}

    def add(self, dest, source):
        lower = dest.lower()
        skipped = "arm\\" in lower.replace("/", "\\") or "samples/" in lower
        if skipped or lower.endswith((".msi", ".msm")) or os.path.basename(lower) == "vctip.exe":
            return
        previous = self.entries.get(lower)
        if previous and previous[1] != source and read(previous[1]) != read(source):
            sys.exit(f"error: two different files for {dest}: {previous[1]} and {source}")
        self.entries[lower] = (dest, source)

    def tree(self, source, dest):
        for full, rel in walk(source):
            self.add(f"{dest}/{rel}", full)


def read(source):
    if isinstance(source, bytes):
        return source
    with open(source, "rb") as f:
        return f.read()


def set_env(vc_tools):
    """SetEnv.x64.json / SetEnv.x86.json as package_from_installed.py's GenerateSetEnvCmd writes them."""
    vc = vc_tools.split("/")
    kit = ["Windows Kits", "10"]
    common = {
        "VSINSTALLDIR": [[".\\"]],
        "VCINSTALLDIR": [["VC\\"]],
        "INCLUDE": [kit + ["Include", SDK, d] for d in ("um", "shared", "winrt", "ucrt")]
        + [vc + ["include"], vc + ["atlmfc", "include"]],
        "LIBPATH": [vc + ["lib", "x86", "store", "references"], kit + ["UnionMetadata", SDK]],
        "VCToolsInstallDir": [vc[:-1] + [vc[-1] + "\\"]],
    }
    out = {}
    for cpu in ("x86", "x64", "arm64"):
        path = [kit + ["bin", SDK, "x64"], vc + ["bin", "HostX64", cpu]]
        if cpu == "x86":
            path.append(vc + ["bin", "HostX64", "x64"])
        lib = [vc + ["lib", cpu], kit + ["Lib", SDK, "um", cpu], kit + ["Lib", SDK, "ucrt", cpu],
               vc + ["atlmfc", "lib", cpu]]
        out[cpu] = json.dumps({"env": {**common, "PATH": path, "LIB": lib}}).encode()
    return out


def collect(vs, debuggers):
    files = Files()
    versions = os.listdir(find(vs, "VC/Tools/MSVC"))
    if len(versions) != 1:
        sys.exit(f"error: expected one MSVC version, found {versions}")
    version = versions[0]
    vc_tools = f"VC/Tools/MSVC/{version}"

    for sub in ("bin", "idl", "include", "lib"):
        files.tree(find(vs, f"DIA SDK/{sub}"), f"DIA SDK/{sub}")
    for sub in ("atlmfc", "crt", "bin", "include", "lib"):
        files.tree(find(vs, f"{vc_tools}/{sub}"), f"{vc_tools}/{sub}")
    redist = find(vs, "VC/Redist")
    files.tree(redist, "VC/redist")

    # Runtime DLLs next to the binaries that need them.
    msvc_redist = find(redist, f"MSVC/{version}")

    def crt(folder, suffix):
        found = [e for e in os.listdir(folder) if e.startswith("Microsoft.VC") and e.endswith(suffix)]
        if len(found) != 1:
            sys.exit(f"error: expected one *{suffix} in {folder}, found {found}")
        return os.path.join(folder, found[0])

    for cpu, targets in (("x86", ("sys32", "Windows Kits/10/bin/x86")),
                         ("x64", ("sys64", "VC/bin/amd64_x86", "VC/bin/amd64", "Windows Kits/10/bin/x64")),
                         ("arm64", ("sysarm64", "VC/bin/amd64_arm64", "VC/bin/arm64", "Windows Kits/10/bin/arm64"))):
        for target in targets:
            files.tree(crt(find(msvc_redist, cpu), ".CRT"), target)
        files.tree(crt(find(msvc_redist, f"debug_nonredist/{cpu}"), ".DebugCRT"), targets[0])

    # The SDK, one version, without the parts a build never reads.
    sdk = find(vs, "Windows Kits/10")
    unused = ("references/", "windows performance toolkit/", "testing/", "app certification kit/",
              "extension sdks/", "assessment and deployment kit/", "debuggers/")
    for full, rel in walk(sdk):
        lower = rel.lower()
        if lower.startswith(unused):
            continue
        if lower.startswith(("include/", "lib/", "source/", "bin/")) and SDK not in lower:
            continue
        files.add(f"Windows Kits/10/{rel}", full)
    for folder in debuggers:
        files.tree(folder, "Windows Kits/10/Debuggers")

    for cpu, targets in (("x86", ("Windows Kits/10/bin/x86", "sys32")),
                         ("x64", ("VC/bin/amd64_x86", "VC/bin/amd64", "Windows Kits/10/bin/x64", "sys64"))):
        ucrt = find(sdk, f"Redist/{SDK}/ucrt/DLLs/{cpu}")
        for target in targets:
            files.tree(ucrt, target)
    for cpu, target in (("x86", "sys32"), ("x64", "sys64"), ("arm64", "sysarm64")):
        files.add(f"{target}/ucrtbased.dll", find(sdk, f"bin/{SDK}/{cpu}/ucrt/ucrtbased.dll"))

    for cpu, data in set_env(vc_tools).items():
        files.add(f"Windows Kits/10/bin/SetEnv.{cpu}.json", data)
    files.add("VS_VERSION", f"{VS_VERSION}\n".encode())

    for needed in ("windows kits/10/debuggers/x64/dbghelp.dll", "windows kits/10/debuggers/arm64/dbghelp.dll", f"windows kits/10/include/{SDK}/um/windows.h",
                   f"{vc_tools}/bin/hostx64/x64/cl.exe".lower(),
                   f"{vc_tools}/bin/hostx64/arm64/cl.exe".lower(), "dia sdk/bin/amd64/msdia140.dll"):
        if needed not in files.entries:
            sys.exit(f"error: the package would miss {needed}")
    return files


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--vs", required=True)
    parser.add_argument("--debuggers", required=True, action="append")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    files = collect(os.path.abspath(args.vs), [os.path.abspath(d) for d in args.debuggers])
    os.makedirs(args.out, exist_ok=True)
    partial = os.path.join(args.out, "toolchain.partial")
    digest = hashlib.sha1()
    # The order and bytes get_toolchain_if_necessary.CalculateHash reads from the unpacked "vs_files" folder.
    ordered = sorted(files.entries.values(), key=lambda e: e[0].replace("/", "\\").lower())
    with zipfile.ZipFile(partial, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as zf:
        for dest, source in ordered:
            data = read(source)
            digest.update(("vs_files\\" + dest.replace("/", "\\")).lower().encode())
            digest.update(data)
            zf.writestr(zipfile.ZipInfo(dest), data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=1)
    final = os.path.join(args.out, digest.hexdigest()[:10] + ".zip")
    os.replace(partial, final)
    print(f"{len(ordered)} files -> {final}")


if __name__ == "__main__":
    main()
