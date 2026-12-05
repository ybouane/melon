# Run ON WINDOWS, once per Chromium toolchain change: packages the installed Visual Studio + Windows SDK into the zip the
# Mac cross-build uses (Chromium docs/win_cross.md, depot_tools win_toolchain/package_from_installed.py).
#
# Install first (docs/windows_build_instructions.md at the pinned revision):
#   * Visual Studio 2026 (Build Tools is enough): "Desktop development with C++" + "MFC/ATL support"
#     and the ARM64 compilers and MFC ("MSVC ... ARM64 build tools", "C++ MFC for ARM64")
#   * Windows 11 SDK 10.0.28000.x, with "Debugging Tools for Windows" 10.0.26100.3323 or newer.
#     On ARM64 Windows the x64 debuggers are NOT installed: copy "Windows Kits\10\Debuggers\x64" from an x64 machine, or
#     extract the SDK's "X64 Debuggers And Tools-x64_en-us.msi" with: msiexec /a <msi> /qn TARGETDIR=<folder>
#   * Python 3, and depot_tools' win_toolchain folder (package_from_installed.py, get_toolchain_if_necessary.py).
# About 20 GB of free disk covers the install; the script also unpacks its own zip into %TEMP% to hash it.
#
#   powershell -File package-toolchain.ps1 -DepotToolsWinToolchain C:\depot\win_toolchain -Out Z:\toolchain
param(
  [Parameter(Mandatory)] [string] $DepotToolsWinToolchain,
  [Parameter(Mandatory)] [string] $Out,
  [string] $SdkVersion = "10.0.28000.0",
  [string] $VsVersion = "2026"
)
$ErrorActionPreference = "Stop"
$kits = "${env:ProgramFiles(x86)}\Windows Kits\10"
$problems = @()
if (-not (Test-Path "$kits\Include\$SdkVersion")) { $problems += "Windows SDK $SdkVersion is not installed" }
if (-not (Test-Path "$kits\Debuggers\x64\dbghelp.dll")) { $problems += "x64 Debugging Tools are missing ($kits\Debuggers\x64)" }
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = if (Test-Path $vswhere) { & $vswhere -all -products * -format value -property installationVersion | Where-Object { $_ -like "18.*" } }
if (-not $vs) { $problems += "Visual Studio $VsVersion (version 18) is not installed" }
if (-not (Get-Command python -ErrorAction SilentlyContinue)) { $problems += "python is not on PATH" }
$free = (Get-PSDrive ($env:TEMP.Substring(0, 1))).Free / 1GB
if ($free -lt 8) { $problems += ("only {0:N1} GB free for %TEMP%; the hashing step needs about 8 GB" -f $free) }
if ($problems) { $problems | ForEach-Object { Write-Output "missing: $_" }; exit 1 }

New-Item -ItemType Directory -Force $Out | Out-Null
Set-Location $Out
# ARM64 stays in: gn on an ARM64 build machine loads that toolchain too. --allow_multiple_vs_installs: an older VS may sit beside 2026.
python "$DepotToolsWinToolchain\package_from_installed.py" $VsVersion -w $SdkVersion --allow_multiple_vs_installs
if ($LASTEXITCODE) { exit $LASTEXITCODE }
Write-Output "Copy the <hash>.zip from $Out into the Mac's <windows checkout>/toolchain/, then run tooling/win/setup.sh --hooks"
