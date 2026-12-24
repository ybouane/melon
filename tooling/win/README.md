# Windows: cross-build on a Mac, run on Windows

Chromium supports building Windows x64 on an Apple Silicon Mac
([docs/win_cross.md](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/win_cross.md)). The Mac compiles; the
Windows machine (or VM) only runs and tests.

## Once

1. `tooling/win/vm.env` (not committed):

   ```bash
   MELON_WIN_HOST="user@address"          # reachable over SSH with a key
   MELON_WIN_KEY="$HOME/.ssh/key"       # or MELON_WIN_PASSWORD="…" (this file only, never commit it)
   MELON_WIN_SHELL="cmd"                 # the server's SSH default shell: cmd (OpenSSH's default) or powershell
   MELON_WIN_ARCH="x64"                  # or arm64: what build, stage and dev target
   MELON_WIN_ROOT="/path/to/chromium-win" # an independent checkout, ~100 GB; the macOS tree is not touched
   MELON_WIN_REMOTE="C:/melon-dev"
   ```

2. `tooling/win/setup.sh` syncs that checkout at the pinned Chromium version with `target_os = ["win"]`.
3. Make the toolchain zip (below), put it in `$MELON_WIN_ROOT/toolchain/`, then run `tooling/win/setup.sh --hooks`.

## Toolchain zip

Either on Windows, with `package-toolchain.ps1` (see its header for what must be installed), or entirely on the Mac:

1. `brew install msitools`.
2. Download MSVC and the Windows SDK with [msvc-wine](https://github.com/mstorsjo/msvc-wine)'s `vsdownload.py`, which
   asks you to accept Microsoft's license:

   ```bash
   python3 -I msvc-wine/vsdownload.py --major 18 --sdk-version 10.0.28000 --architecture x64 arm64 --host-arch x64 \
     --with-atl yes --with-mfc yes --with-dia yes --with-msbuild no \
     --cache <cache> --dest <vs> --keep-unpack --skip-patch
   ```
3. Get the SDK's x64 Debugging Tools, which that download does not include: `winsdksetup.exe` (in the cache) carries a
   manifest naming the debugger installers, their cabinets, hashes and download address. Unpack
   `X64 Debuggers And Tools-x64_en-us.msi` (x64) and `SDK Debuggers-x86_en-us.msi` (has the ARM64 ones) with
   `msiextract`. Not scripted here.
4. `python3 -I tooling/win/package-toolchain-mac.py --vs <vs> --debuggers "<x64>/Windows Kits/10/Debuggers" --debuggers "<sdk>/Program Files/Windows Kits/10/Debuggers" --out $MELON_WIN_ROOT/toolchain`

If the checkout is on a case-sensitive volume, the scripts link the unpacked toolchain to a folder on the system disk
(`MELON_WIN_TOOLCHAIN_FS` to choose another).

## Every day

| Command | Script | Does |
|---|---|---|
| `build:win` | `build.sh [target]` | `gn gen` (args from `args.gn`) and `autoninja` in `out/win-<arch>` |
| (stage) | `stage.sh <gn label> <name>` | collects the target's runtime files from `gn desc runtime_deps` |
| `deploy:win` | `deploy.sh <folder> <name>` | sends only the files whose SHA-256 differs |
| `run:win` | `run.sh <name> <program> [args]` | starts it in the signed-in desktop session; returns logs, open window titles and a screenshot |
| `dev:win` | `dev.sh <gn label> <program> [args]` | build, stage, deploy, run |
| `test:win` | `test.sh <name> <program> [args]` | runs over SSH, keeps the output, returns the exit code |

Results land in `engine/build/out/win-run/<name>/<time>/`.

Validation order: `base_unittests` → `views_examples_with_content` (Views + Aura + a page) → Melon's Phase 1 shell:

```bash
tooling/win/dev.sh //melon/desktop_shell:melon_shell_poc melon_shell_poc.exe --command-bar --disable-features=CalculateNativeWinOcclusion   # --material=mica|mica-alt|acrylic|none
```

`build.sh` copies `engine/overlay/melon/desktop_shell` into the checkout; edit it in the repository.

## Things to know

- Use `--enable-logging` to log into the run's `chrome.log`; `--enable-logging=stderr` opens a console over the window.
- `patches/` holds the Chromium changes the Windows checkout needs; `build.sh` applies them. The one so far lets an ARM64
  build be configured on a Mac.
- `MELON_WIN_SCENARIO=tooling/win/scenarios/poc.ps1` drives the window after the wait, with the helpers in `drive.ps1`;
  its log and screenshots come back with the results.
- A program started over plain SSH has no desktop. `run.sh` uses a scheduled task with `/IT`, so someone must be signed
  in on the Windows console.
- Documented cross-build limits: no `.asm` (so Crashpad reports no crashes), no 32-bit builds from a Mac, no
  `js2gtest`, no remote execution from a Mac host.
- On ARM64 Windows build `arm64` (native). An x64 build runs there only under emulation: good for behaviour, not for
  performance.
- A VM without a 3D-capable GPU renders in software, and the DWM materials (Mica, Acrylic) need Windows 11 22H2
  (build 22621) or newer. Judge visuals and frame rates on real hardware.

## Native Node dependencies of the Core on Windows

| Package | Windows binaries |
|---|---|
| `node-pty` | prebuilds for x64 and arm64 ship inside the package |
| `@vscode/ripgrep` | per-platform optional package (`@vscode/ripgrep-win32-x64`), fetched when staging a Windows runtime |
| Claude Agent SDK, Codex | per-platform optional packages, same |

`tooling/package-core.mjs` does not yet assemble a Windows runtime from a Mac; it needs those packages and the Node
zip, which it already knows how to download and verify.

## The product's Chromium changes

Run `tooling/win/prepare.sh` once after `setup.sh`: it applies ungoogled-chromium's patches and domain substitution and
Melon's cross-platform patches, the same changes the macOS engine builds with. `build.sh` adds the Windows-only ones in
`patches/`. `args.gn` carries ungoogled-chromium's GN flags.

## Release and development builds

A release build is official, non-component, ThinLTO and PGO (`tooling/release-build.sh` writes its `args.gn` and fetches
the PGO profiles); `MELON_OFFICIAL=1` or `MELON_RELEASE=1` asks for one. An out folder keeps its kind until asked
otherwise, and changing it recompiles everything, so keep them apart:

    MELON_RELEASE=1 MELON_WIN_OUT=out/win-arm64-release MELON_WIN_ARCH=arm64 MELON_NINJA_JOBS=10 nice tooling/win/build.sh chrome

## Official build

`MELON_OFFICIAL=1` makes `build.sh` and `stage.sh` produce an official build: the watermelon mark (program icon, shell
`appicon.png`, chrome:// product logos; `tooling/desktop-brand.sh`) and Melon Cloud's configuration written to `cloud.json`
beside the program (`tooling/cloud-json.sh`), and `update.json` (the self-updater's feed, the same origin). `MELON_CLOUD_URL`, `MELON_CLOUD_PUBKEY` and `MELON_CLOUD_BUILD_KEY` come from
the environment only, and the version must be `<chromium>-<MAJOR.MINOR.PATCH>` (`tooling/melon-version.sh`). Without
`MELON_OFFICIAL=1` it is a self-build: titanium icon, no `cloud.json`, cloud features off. `package.sh` makes
a zip with `install.ps1` (`MELON_PACKAGE_OUT` chooses the folder) and refuses an official build that was staged without `cloud.json`.
`installer.sh` then turns that zip into `Melon-Setup-<arch>.exe` (`melon.iss`, Inno Setup 6, built on the test machine;
`winget install JRSoftware.InnoSetup` there once): a per-user install into `%LOCALAPPDATA%\Programs\Melon` with a Start
menu shortcut and an uninstall entry. Uninstalling removes the program and keeps profiles and data.
Neither the zip nor the installer is code-signed. `stage.sh <label> <name>` keeps a second copy next to a self-build, so both can be deployed side by side (`deploy.sh <folder> <name>`).
