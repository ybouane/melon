# Windows: cross-build on a Mac, run on Windows

Chromium supports building Windows x64 on an Apple Silicon Mac
([docs/win_cross.md](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/win_cross.md)). The Mac compiles; the
Windows machine (or VM) only runs and tests.

## Once

1. `tooling/win/vm.env` (not committed):

   ```bash
   MELON_WIN_HOST="user@address"          # reachable over SSH with a key
   MELON_WIN_KEY="$HOME/.ssh/key"
   MELON_WIN_ROOT="/path/to/chromium-win" # an independent checkout, ~100 GB; the macOS tree is not touched
   MELON_WIN_REMOTE="C:/melon-dev"
   ```

2. `tooling/win/setup.sh` syncs that checkout at the pinned Chromium version with `target_os = ["win"]`.
3. Make the toolchain zip on Windows with `package-toolchain.ps1` (see its header for what must be installed), put it in
   `$MELON_WIN_ROOT/toolchain/`, then run `tooling/win/setup.sh --hooks`.

## Every day

| Command | Script | Does |
|---|---|---|
| `build:win` | `build.sh [target]` | `gn gen` (args from `args.gn`) and `autoninja` in `out/win-x64` |
| (stage) | `stage.sh <gn label> <name>` | collects the target's runtime files from `gn desc runtime_deps` |
| `deploy:win` | `deploy.sh <folder> <name>` | sends only the files whose SHA-256 differs |
| `run:win` | `run.sh <name> <program> [args]` | starts it in the signed-in desktop session; returns logs, open window titles and a screenshot |
| `dev:win` | `dev.sh <gn label> <program> [args]` | build, stage, deploy, run |
| `test:win` | `test.sh <name> <program> [args]` | runs over SSH, keeps the output, returns the exit code |

Results land in `engine/build/out/win-run/<name>/<time>/`.

Validation order: `base_unittests` → `views_examples_with_content` (Views + Aura + a page) → Melon's Phase 1 shell.

## Things to know

- A program started over plain SSH has no desktop. `run.sh` uses a scheduled task with `/IT`, so someone must be signed
  in on the Windows console.
- Documented cross-build limits: no `.asm` (so Crashpad reports no crashes), no 32-bit builds from a Mac, no
  `js2gtest`, no remote execution from a Mac host.
- A test machine on ARM64 Windows runs the x64 build under emulation: good for behaviour, not for performance.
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
