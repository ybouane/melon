# Linux: cross-build on a Mac, run on Ubuntu

Chromium does not support building Linux from a Mac, but it works for arm64 with the pinned toolchain: the Mac compiles
with Chromium's own clang/lld (its package carries the `aarch64-unknown-linux-gnu` runtimes) against the Debian
bullseye arm64 sysroot, and builds the host tools (`mksnapshot`, `protoc`, ...) natively for macOS. The Linux machine (a
UTM VM) only runs and tests. Mirrors `tooling/win`.

## Once

1. `tooling/linux/vm.env` (never committed):

   ```bash
   MELON_LINUX_HOST="user@address"        # an IPv6 link-local address works when the Mac has no route: user@fe80::…%bridge101
   MELON_LINUX_USER="user"
   MELON_LINUX_PASSWORD="…"               # or MELON_LINUX_KEY="$HOME/.ssh/key"
   MELON_LINUX_REMOTE="/home/user/melon-port"
   MELON_LINUX_ROOT="/Volumes/ExternalSSD/chromium-linux"   # an independent checkout, ~100 GB
   ```

2. `tooling/linux/setup.sh` syncs the checkout (`target_os = ["linux"]`) at the pinned version and runs the hooks
   (sysroot, clang, Rust, node).
3. `tooling/linux/prepare.sh` applies ungoogled-chromium's patches and Melon's cross-platform patches (as the macOS
   engine and the Windows tree get).
4. Web UI and Core: `(cd apps/shell-ui && npm run build)`, `(cd apps/browser-chrome && npm run build)`, then
   `PATH=<a node with pnpm>:$PATH tooling/linux/core.sh` (packages Core with Node 22 and a cross-built `node-pty`
   into `dist/linux-runtime-arm64/core`).

## Every day

| Script | Does |
|---|---|
| `build.sh [target]` | copies the overlay into the checkout, `gn gen` (args from `args.gn`), `autoninja`; default target `chrome` |
| `stage.sh //chrome:chrome melon` | collects runtime files (+ Core, web tools, shell UI) into `out/linux-arm64/stage/melon` |
| `deploy.sh <folder> melon` | rsync (by checksum) to `$MELON_LINUX_REMOTE/apps/melon` |
| `run.sh melon chrome [args]` | runs in the VM's GNOME session (sandbox on; `MELON_LINUX_NO_SANDBOX=1` opts out), takes shell pictures, returns logs |
| `start.sh` / `shot.sh` / `drive.mjs` / `tunnel.sh` | start for driving, picture (menus included), CDP driver (`key , 2` = Ctrl+,; `MELON_CDP_URL=window=private` picks a window) |
| `apparmor.sh` | once: lets the dev copy use user namespaces (Ubuntu 23.10+) |
| `launcher.sh [install\|remove] [--favorite]` | desktop entry + icon (+ dock favourite) for the deployed build, so it starts from Activities like an installed browser |
| `package.sh` | `.deb`, `.rpm` (`rpmpack.py`, a pure-Python writer: no rpmbuild needed) + tarball from the staged program (`packaging/linux/`); the tarball's `install.sh` installs and uninstalls it for one user |
| `appimage.sh` | `Melon-<version>-<arch>.AppImage` from the tarball: squashfs made on the VM (`squashfs-tools`) + the vendored type2 runtime (`packaging/linux/appimage/`, sha256 pinned); where the system refuses user namespaces to an AppImage, `AppRun` asks every time before running with `--no-sandbox` (and doesn't start without a dialog tool), `--melon-install-sandbox-profile` fixes that once |
| `scenarios/*.sh` | `onboard.sh`, `surfaces.sh` (every shared surface), `glass.sh` (wallpaper glass + refresh) |

Results land in `engine/build/out/linux-run/<name>/<time>/`.

## Things to know

- Screenshots: GNOME refuses `org.gnome.Shell.Screenshot` to ordinary programs, and the portal asks the person.
  `run.sh` therefore uses the shell's own test watcher: with `MELON_SHOT_DIR` set, writing a name into
  `$MELON_SHOT_DIR/request` saves the window's composited output as `<name>.png`. Nothing from the desktop is read.
- Glass: see docs/PORTING.md (Linux). Parity statuses: docs/LINUX-PARITY.md.
- Driving: the Core's data goes to `<profile folder>/melon` (`--melon-home`), never `~/.local/share/melon`. Native menus are painted into `shot.sh` pictures; they do not close with a CDP Escape (restart with `start.sh`).
- Only arm64 is wired (the VM is Apple Silicon); `MELON_LINUX_ARCH=x64` needs the matching sysroot and args.

## Release and development builds

A release build is official, non-component, ThinLTO and PGO (`tooling/release-build.sh` writes its `args.gn` and fetches
the PGO profiles); `MELON_OFFICIAL=1` or `MELON_RELEASE=1` asks for one. An out folder keeps its kind until asked
otherwise, and changing it recompiles everything, so keep them apart:

    MELON_RELEASE=1 MELON_LINUX_OUT=out/linux-arm64-release MELON_LINUX_ARCH=arm64 MELON_NINJA_JOBS=10 nice tooling/linux/build.sh chrome

## Official build

`MELON_OFFICIAL=1` makes `build.sh` and `stage.sh` produce an official build: the watermelon mark (program icon, shell
`appicon.png`, chrome:// product logos; `tooling/desktop-brand.sh`) and Melon Cloud's configuration written to `cloud.json`
beside the program (`tooling/cloud-json.sh`). `MELON_CLOUD_URL`, `MELON_CLOUD_PUBKEY` and `MELON_CLOUD_BUILD_KEY` come from
the environment only, and the version must be `<chromium>-<MAJOR.MINOR.PATCH>` (`tooling/melon-version.sh`). Without
`MELON_OFFICIAL=1` it is a self-build: titanium icon, no `cloud.json`, cloud features off. `package.sh` makes
a `.deb` and a tarball (`MELON_PACKAGE_OUT` chooses the folder) and refuses an official build that was staged without `cloud.json`.
A tarball install updates itself (Core `appupdate`: the same signed `update.json` feed as Windows, a `.tar.gz` release, swap on restart by `apply-update.sh`); a `.deb` or `.rpm` install (`dpkg-query -S` / `rpm -qf` finds the program under /opt or /usr) is only told to update with apt or dnf (the repositories are made by melon-cloud's release tooling); an AppImage (`MELON_PACKAGE=appimage`, `APPIMAGE`) downloads the new AppImage (`/v1/updates/melon?format=appimage`), verifies it and swaps the file when Melon quits (`APPLY_APPIMAGE_SH`). `update-e2e.sh prepare|start|state` runs the whole path against a local fake feed (`fixtures/feed.py`) in the VM. `stage.sh <label> <name>` keeps a second copy next to a self-build, so both can be deployed side by side (`deploy.sh <folder> <name>`; `launcher.sh` takes `MELON_LINUX_APP=<name>`).
