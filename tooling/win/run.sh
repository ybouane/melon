#!/usr/bin/env bash
# run:win — start a program in the signed-in desktop session, then fetch its output and a screenshot.
#   tooling/win/run.sh <name> <program in the app folder, or a full C:/ path> [args ...]
#   MELON_WIN_WAIT=8   seconds before the screenshot      MELON_WIN_KEEP=1   leave the program running
#   MELON_WIN_ENV="NAME=value NAME2=value2"   environment variables for the program (no spaces in values)
#   MELON_WIN_SCENARIO=file.ps1   input and screenshots after the wait, with drive.ps1's helpers (shot-*.png, scenario.log)
source "$(dirname "$0")/common.sh"
[ $# -ge 2 ] || die "usage: run.sh <name> <program> [args ...]"
NAME="$1"; PROG="$2"; shift 2
WAIT="${MELON_WIN_WAIT:-8}"
STAMP="$(date +%Y%m%d-%H%M%S)-$$"
RUN="$REMOTE/run/$NAME-$STAMP"
OUTDIR=$(results_dir "$NAME")
case "$PROG" in ?:*) EXE="$PROG" ;; *) EXE="$REMOTE/apps/$NAME/$PROG"; STAGED="$REMOTE/apps/$NAME/out/win/$PROG" ;; esac
ARGS=""
for a in "$@"; do ARGS="$ARGS${ARGS:+,}$(psq "$(winarg "$a")")"; done

# An SSH session has no desktop. A scheduled task created with /IT runs in the console session, where windows show.
TMP=$(mktemp -d)
cat > "$TMP/launch.ps1" <<PS
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
\$env:CHROME_LOG_FILE = '$RUN/chrome.log'
$(for kv in ${MELON_WIN_ENV:-}; do printf "\$env:%s = '%s'\n" "${kv%%=*}" "${kv#*=}"; done)
\$a = @($ARGS)
\$exe = $(psq "$EXE")
if (Test-Path $(psq "${STAGED:-$EXE}")) { \$exe = $(psq "${STAGED:-$EXE}") }
\$s = @{ FilePath = \$exe; PassThru = \$true; RedirectStandardOutput = '$RUN/stdout.log'; RedirectStandardError = '$RUN/stderr.log' }
if (\$a.Count) { \$s.ArgumentList = \$a }
try { \$p = Start-Process @s -ErrorAction Stop } catch { \$_ | Out-File -Encoding utf8 '$RUN/launch-error.log'; 'done' | Out-File '$RUN/done'; exit 1 }
Start-Sleep -Seconds $WAIT
\$run = '$RUN'
if (Test-Path '$RUN/scenario.ps1') { try { . '$RUN/drive.ps1'; . '$RUN/scenario.ps1' } catch { "scenario failed: \$_ \$(\$_.InvocationInfo.PositionMessage)" | Out-File -Append -Encoding utf8 '$RUN/scenario.log' } }
\$w = (Get-Process | Where-Object { \$_.MainWindowTitle } | ForEach-Object { \$_.ProcessName + ': ' + \$_.MainWindowTitle }) -join ' | '
\$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
\$bmp = New-Object System.Drawing.Bitmap \$b.Width, \$b.Height
[System.Drawing.Graphics]::FromImage(\$bmp).CopyFromScreen(\$b.Location, [System.Drawing.Point]::Empty, \$b.Size)
\$bmp.Save('$RUN/screen.png')
"running=\$(-not \$p.HasExited) exit=\$(if (\$p.HasExited) { \$p.ExitCode }) session=\$((Get-Process -Id \$PID).SessionId)" | Out-File -Encoding utf8 '$RUN/status.txt'
"windows: \$w" | Out-File -Append -Encoding utf8 '$RUN/status.txt'
if ('${MELON_WIN_KEEP:-0}' -ne '1' -and -not \$p.HasExited) { taskkill /PID \$p.Id /T /F | Out-Null }
'done' | Out-File '$RUN/done'
PS
win_ps "New-Item -ItemType Directory -Force $(psq "$RUN") | Out-Null"
win_scp "$TMP/launch.ps1" "$MELON_WIN_HOST:$RUN/launch.ps1"
if [ -n "${MELON_WIN_SCENARIO:-}" ]; then
  win_scp "$WIN_TOOLS/drive.ps1" "$MELON_WIN_HOST:$RUN/drive.ps1"
  win_scp "$MELON_WIN_SCENARIO" "$MELON_WIN_HOST:$RUN/scenario.ps1"
fi
win_ps "# conhost --headless: no console window appears over the program in the screenshot.
\$t = 'conhost.exe --headless powershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File \"$RUN/launch.ps1\"'
schtasks /Create /TN MelonDevRun /TR \$t /SC ONCE /ST 23:59 /IT /F | Out-Null
schtasks /Run /TN MelonDevRun | Out-Null
\$d = (Get-Date).AddSeconds($((WAIT + ${MELON_WIN_SCENARIO_TIME:-90})))
while (-not (Test-Path $(psq "$RUN/done")) -and (Get-Date) -lt \$d) { Start-Sleep 1 }
schtasks /Delete /TN MelonDevRun /F | Out-Null
if (-not (Test-Path $(psq "$RUN/done"))) { 'timed out: is someone signed in on the console?'; exit 1 }"
for f in status.txt stdout.log stderr.log chrome.log launch-error.log screen.png; do
  win_scp "$MELON_WIN_HOST:$RUN/$f" "$OUTDIR/$f" 2>/dev/null || true
done
if [ -n "${MELON_WIN_SCENARIO:-}" ]; then
  win_scp "$MELON_WIN_HOST:$RUN/scenario.log" "$OUTDIR/scenario.log" 2>/dev/null || true
  win_scp "$MELON_WIN_HOST:$RUN/shot-*.png" "$OUTDIR/" 2>/dev/null || true
  [ -f "$OUTDIR/scenario.log" ] && tr -d '\r' < "$OUTDIR/scenario.log"
fi
[ -f "$OUTDIR/status.txt" ] && cat "$OUTDIR/status.txt" | tr -d '\r\357\273\277'
[ -f "$OUTDIR/launch-error.log" ] && cat "$OUTDIR/launch-error.log"
echo "results in $OUTDIR"
