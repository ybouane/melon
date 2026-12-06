#!/usr/bin/env bash
# Starts the fixture web server on the test machine, detached and without a window (idempotent after a restart of it).
source "$(dirname "$0")/../common.sh"
win_scp "$(dirname "$0")/serve.ps1" "$(dirname "$0")"/*.html "$MELON_WIN_HOST:C:/Users/ybouane/"
win_ps 'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*serve.ps1*" -and $_.Name -eq "powershell.exe" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:/Users/ybouane/serve.ps1" }
"server started: " + $r.ReturnValue'
