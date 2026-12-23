#!/usr/bin/env bash
# Builds melon_<version>_<arch>.deb, melon-<version>.<arch>.rpm and a .tar.gz from the staged program (dev.sh / stage.sh first).
#   tooling/linux/package.sh [stage dir]      -> engine/build/out/linux-package/
# The program goes to /opt/melon, with the desktop entry, icons and the AppArmor profile that lets its sandbox run on
# Ubuntu 23.10+; the postinst loads the profile. The tarball's install.sh does the same for one user. x64: MELON_LINUX_ARCH=x64 with a matching build.
source "$(dirname "$0")/common.sh"
STAGE="${1:-$OUT/stage/melon}/out/linux"
[ -x "$STAGE/chrome" ] || die "no staged program at $STAGE (run dev.sh first)"
VERSION="$("$REPO/tooling/melon-version.sh" | head -1 | tr -d ' \n')"; VERSION="${VERSION:-0.0.0}"
DEB_ARCH=arm64; [ "$ARCH" = x64 ] && DEB_ARCH=amd64
# MELON_PACKAGE_OUT: where the .deb and tarball go (default engine/build/out/linux-package). An official build
# (MELON_OFFICIAL=1) must have been staged with the cloud's configuration (tooling/cloud-json.sh), or it is refused.
[ "${MELON_OFFICIAL:-0}" != "1" ] || [ -f "$STAGE/cloud.json" ] || [ "${MELON_SELF_BUILD:-0}" = "1" ] || die "official package: the staged program has no cloud.json"
[ "${MELON_OFFICIAL:-0}" != "1" ] || [ ! -e "$STAGE/test-overrides" ] || die "official package: the staged program is a test copy (test-overrides)"
DEST="${MELON_PACKAGE_OUT:-$REPO/engine/build/out/linux-package}"; mkdir -p "$DEST"
PKG="$REPO/packaging/linux"
python3 -I - "$STAGE" "$PKG" "$DEST" "$VERSION" "$DEB_ARCH" "$(dirname "$0")" <<'PY'
import io, os, sys, tarfile, gzip, time
stage, pkg, dest, version, arch, tools = sys.argv[1:7]
sys.path.insert(0, tools)
from rpmpack import build_rpm, RpmFile
now = int(time.time())

def addfile(t, name, data=None, path=None, mode=0o644):
    ti = tarfile.TarInfo(name); ti.uid = ti.gid = 0; ti.uname = ti.gname = "root"; ti.mtime = now
    if path is not None:
        data = open(path, "rb").read()
        if os.access(path, os.X_OK): mode = 0o755
    ti.size = len(data); ti.mode = mode
    t.addfile(ti, io.BytesIO(data))

def addlink(t, name, target):
    ti = tarfile.TarInfo(name); ti.type = tarfile.SYMTYPE; ti.linkname = target; ti.uid = ti.gid = 0; ti.uname = ti.gname = "root"; ti.mtime = now; ti.mode = 0o777
    t.addfile(ti)

def adddir(t, name):
    ti = tarfile.TarInfo(name); ti.type = tarfile.DIRTYPE; ti.mode = 0o755; ti.uid = ti.gid = 0; ti.uname = ti.gname = "root"; ti.mtime = now
    t.addfile(ti)

def payload(t, prefix):
    seen = set()
    def dirs(p):
        parts = p.strip("/").split("/")
        for i in range(1, len(parts) + 1):
            d = "/".join(parts[:i])
            if d not in seen: seen.add(d); adddir(t, prefix + d)
    dirs("opt/melon")
    for root, ds, fs in os.walk(stage):
        rel = os.path.relpath(root, stage)
        for d in sorted(ds):
            r = d if rel == "." else rel + "/" + d
            # A link to a folder (Core's node_modules is a pnpm tree of them) stays a link; os.walk does not follow it.
            if os.path.islink(os.path.join(root, d)): addlink(t, prefix + "opt/melon/" + r, os.readlink(os.path.join(root, d)))
            else: dirs("opt/melon/" + r)
        for f in sorted(fs):
            p = os.path.join(root, f); r = f if rel == "." else rel + "/" + f
            if f in ('libVkICD_mock_icd.so', 'libVkLayer_khronos_validation.so'): continue
            if os.path.islink(p): addlink(t, prefix + "opt/melon/" + r, os.readlink(p)); continue
            addfile(t, prefix + "opt/melon/" + r, path=p, mode=0o755 if os.access(p, os.X_OK) else 0o644)
    for src, dst in [("melon.desktop", "usr/share/applications/melon.desktop"), ("apparmor-melon", "etc/apparmor.d/melon")]:
        dirs(os.path.dirname(dst)); addfile(t, prefix + dst, path=os.path.join(pkg, src))
    icon = os.path.join(stage, "shell_ui", "appicon.png")
    if os.path.exists(icon):
        dirs("usr/share/icons/hicolor/512x512/apps"); addfile(t, prefix + "usr/share/icons/hicolor/512x512/apps/melon.png", path=icon)
    dirs("usr/bin"); ti = tarfile.TarInfo(prefix + "usr/bin/melon"); ti.type = tarfile.SYMTYPE; ti.linkname = "/opt/melon/chrome"; ti.uid = ti.gid = 0; ti.mtime = now; t.addfile(ti)

# tar.gz (a folder named melon)
with tarfile.open(os.path.join(dest, f"melon-{version}-linux-{'x64' if arch == 'amd64' else arch}.tar.gz"), "w:gz") as t:
    for root, ds, fs in os.walk(stage):
        # Links to folders show up among the folders and are not followed: they go in as links.
        for f in sorted(fs + [d for d in ds if os.path.islink(os.path.join(root, d))]):
            p = os.path.join(root, f)
            t.add(p, arcname="melon/" + os.path.relpath(p, stage), recursive=False, filter=lambda i: (setattr(i, "uid", 0), setattr(i, "gid", 0), i)[2])
    # ./install.sh puts this folder in the user's menu (and uninstalls it).
    t.add(os.path.join(pkg, "install.sh"), arcname="melon/install.sh", filter=lambda i: (setattr(i, "uid", 0), setattr(i, "gid", 0), setattr(i, "mode", 0o755), i)[3])

# deb
def targz(fill):
    raw = io.BytesIO()
    with gzip.GzipFile(fileobj=raw, mode="wb", mtime=now) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.GNU_FORMAT) as t: fill(t)
    return raw.getvalue()

data = targz(lambda t: payload(t, "./"))
size_kb = sum(os.path.getsize(os.path.join(r, f)) for r, _, fs in os.walk(stage) for f in fs) // 1024
control = f"""Package: melon
Version: {version}
Architecture: {arch}
Maintainer: Melon <support@melon.surf>
Installed-Size: {size_kb}
Section: web
Priority: optional
Depends: libasound2t64 | libasound2, libatk-bridge2.0-0t64 | libatk-bridge2.0-0, libatk1.0-0t64 | libatk1.0-0, libcairo2, libcups2t64 | libcups2, libdbus-1-3, libdrm2, libgbm1, libglib2.0-0t64 | libglib2.0-0, libnspr4, libnss3, libpango-1.0-0, libx11-6, libxcb1, libxcomposite1, libxdamage1, libxext6, libxfixes3, libxkbcommon0, libxrandr2, fonts-liberation
Recommends: libsecret-tools, xdg-utils
Description: Melon, the browser built around your projects
 An Arc-style browser on real Chromium with Spaces, tools and agents.
"""
def ctl(t):
    addfile(t, "./control", control.encode())
    for n in ("postinst", "postrm"): addfile(t, "./" + n, path=os.path.join(pkg, n), mode=0o755)
    addfile(t, "./conffiles", b"/etc/apparmor.d/melon\n")
control_tar = targz(ctl)

def ar(entries):
    out = b"!<arch>\n"
    for name, body in entries:
        out += f"{name:<16}{now:<12}{0:<6}{0:<6}{'100644':<8}{len(body):<10}`\n".encode() + body + (b"\n" if len(body) % 2 else b"")
    return out
open(os.path.join(dest, f"melon_{version}_{arch}.deb"), "wb").write(ar([("debian-binary", b"2.0\n"), ("control.tar.gz", control_tar), ("data.tar.gz", data)]))

# rpm (the same program under /opt/melon; Requires are sonames, so they resolve on Fedora, RHEL and openSUSE alike)
import stat as _stat
rpm_arch = {"arm64": "aarch64", "amd64": "x86_64"}[arch]
rversion, _, rrelease = version.partition("-")
rrelease = rrelease or "1"
rfiles, rdirs = [], set()
def rdir(path):
    # Only /opt/melon is the package's own folder; system folders (/usr/share/applications, /etc …) belong to the system and
    # are created by rpm as needed.
    if not path.startswith("/opt/melon"): return
    parts = path.strip("/").split("/")
    for i in range(2, len(parts) + 1):
        d = "/" + "/".join(parts[:i])
        if d not in rdirs: rdirs.add(d); rfiles.append(RpmFile(d, _stat.S_IFDIR | 0o755))
rdir("/opt/melon")
for root, ds, fs in os.walk(stage):
    rel = os.path.relpath(root, stage)
    for d in sorted(ds):
        r = d if rel == "." else rel + "/" + d
        full = os.path.join(root, d)
        if os.path.islink(full): rfiles.append(RpmFile("/opt/melon/" + r, _stat.S_IFLNK | 0o777, link=os.readlink(full)))
        else: rdir("/opt/melon/" + r)
    for f in sorted(fs):
        p = os.path.join(root, f); r = f if rel == "." else rel + "/" + f
        if f in ('libVkICD_mock_icd.so', 'libVkLayer_khronos_validation.so'): continue
        if os.path.islink(p): rfiles.append(RpmFile("/opt/melon/" + r, _stat.S_IFLNK | 0o777, link=os.readlink(p))); continue
        rfiles.append(RpmFile("/opt/melon/" + r, _stat.S_IFREG | (0o755 if os.access(p, os.X_OK) else 0o644), src=p))
for src, dst, cfg in [("melon.desktop", "/usr/share/applications/melon.desktop", False), ("apparmor-melon", "/etc/apparmor.d/melon", True)]:
    rdir(os.path.dirname(dst)); rfiles.append(RpmFile(dst, _stat.S_IFREG | 0o644, src=os.path.join(pkg, src), config=cfg))
icon = os.path.join(stage, "shell_ui", "appicon.png")
if os.path.exists(icon):
    rdir("/usr/share/icons/hicolor/512x512/apps"); rfiles.append(RpmFile("/usr/share/icons/hicolor/512x512/apps/melon.png", _stat.S_IFREG | 0o644, src=icon))
rdir("/usr/bin"); rfiles.append(RpmFile("/usr/bin/melon", _stat.S_IFLNK | 0o777, link="/opt/melon/chrome"))
sonames = ["libasound.so.2", "libatk-1.0.so.0", "libatk-bridge-2.0.so.0", "libcairo.so.2", "libcups.so.2", "libdbus-1.so.3", "libdrm.so.2",
           "libgbm.so.1", "libglib-2.0.so.0", "libnspr4.so", "libnss3.so", "libpango-1.0.so.0", "libX11.so.6", "libxcb.so.1",
           "libXcomposite.so.1", "libXdamage.so.1", "libXext.so.6", "libXfixes.so.3", "libxkbcommon.so.0", "libXrandr.so.2"]
build_rpm(os.path.join(dest, f"melon-{rversion}-{rrelease}.{rpm_arch}.rpm"),
          name="melon", version=rversion, release=rrelease, arch=rpm_arch,
          summary="Melon, the browser built around your projects",
          description="An Arc-style browser on real Chromium with Spaces, tools and agents.",
          license="Apache-2.0", url="https://melon.surf", files=rfiles,
          post=open(os.path.join(pkg, "postinst")).read(), postun=open(os.path.join(pkg, "postrm")).read().replace('"$1" = remove ] || [ "$1" = purge ]', '"$1" = 0 ]'),
          requires=[f"{s}()(64bit)" for s in sonames])

PY
ls -la "$DEST"
