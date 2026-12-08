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
| `run.sh melon chrome [args]` | runs in the VM's GNOME session, takes shell pictures, returns logs |

Results land in `engine/build/out/linux-run/<name>/<time>/`.

## Things to know

- Screenshots: GNOME refuses `org.gnome.Shell.Screenshot` to ordinary programs, and the portal asks the person.
  `run.sh` therefore uses the shell's own test watcher: with `MELON_SHOT_DIR` set, writing a name into
  `$MELON_SHOT_DIR/request` saves the window's composited output as `<name>.png`. Nothing from the desktop is read.
- Glass: see docs/PORTING.md (Linux).
- Only arm64 is wired (the VM is Apple Silicon); `MELON_LINUX_ARCH=x64` needs the matching sysroot and args.
