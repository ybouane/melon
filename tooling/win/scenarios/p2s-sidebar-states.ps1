# Pass 2: the VM now runs at 200% scale; scenario coordinates are in 100% pixels, so every move is scaled.
function Move-To($x, $y) { $r = Rect; $k = [Drive.N]::GetDpiForWindow((Handle)) / 96.0; [void][Drive.N]::SetCursorPos($r.Left + [int]($x * $k), $r.Top + [int]($y * $k)); Start-Sleep -Milliseconds 80 }
# Drives the shell UI through the DevTools port (chrome.exe --remote-debugging-port=9333): Eval runs JavaScript in
# chrome://melon-shell. For seeding test state (localStorage) before screenshots.
function Eval([string]$js) {
  $t = (Invoke-RestMethod http://127.0.0.1:9333/json) | Where-Object { $_.url -like "chrome://melon-shell*" } | Select-Object -First 1
  $ws = New-Object System.Net.WebSockets.ClientWebSocket
  $ws.ConnectAsync([Uri]$t.webSocketDebuggerUrl, [Threading.CancellationToken]::None).Wait()
  $msg = @{ id = 1; method = "Runtime.evaluate"; params = @{ expression = $js; returnByValue = $true } } | ConvertTo-Json -Depth 5 -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($msg)
  $ws.SendAsync([ArraySegment[byte]]::new($bytes), [Net.WebSockets.WebSocketMessageType]::Text, $true, [Threading.CancellationToken]::None).Wait()
  $buf = New-Object byte[] 65536; $out = ""
  do { $r = $ws.ReceiveAsync([ArraySegment[byte]]::new($buf), [Threading.CancellationToken]::None); $r.Wait(); $out += [Text.Encoding]::UTF8.GetString($buf, 0, $r.Result.Count) } while (-not $r.Result.EndOfMessage)
  $ws.Dispose()
  return $out
}
# The sidebar states next to macOS (macref/sb6): seeded tabs, hover, divider, pill slide, multi-select, folder
# toggle, rename, drop bar, split hint, list move, favorites reorder, resize, Work Space arrow, hide/show, float.
function MDown($x, $y) { Move-To $x $y; [Drive.N]::mouse_event(2, 0, 0, 0, 0); Start-Sleep -Milliseconds 150 }
function MMove($x, $y) { $r = Rect; foreach ($i in 1..10) { [void][Drive.N]::SetCursorPos($r.Left + $x, $r.Top + $y - 10 + $i); [Drive.N]::mouse_event(1, 0, 0, 0, 0); Start-Sleep -Milliseconds 30 } }
function MUp { [Drive.N]::mouse_event(4, 0, 0, 0, 0); Start-Sleep -Milliseconds 200 }
function Glide($x1, $y1, $x2, $y2) { $r = Rect; foreach ($i in 1..20) { [void][Drive.N]::SetCursorPos($r.Left + $x1 + [int](($x2 - $x1) * $i / 20), $r.Top + $y1 + [int](($y2 - $y1) * $i / 20)); [Drive.N]::mouse_event(1, 0, 0, 0, 0); Start-Sleep -Milliseconds 25 } }
function Wheel($x, $y, $n) { Move-To $x $y; foreach ($i in 1..[math]::Abs($n)) { [Drive.N]::mouse_event(0x0800, 0, 0, [int](120 * [math]::Sign($n)), [IntPtr]::Zero); Start-Sleep -Milliseconds 40 }; Start-Sleep -Milliseconds 500 }
Clear-Overlays
Start-Sleep -Seconds 4
function Relaunch {
  $exe = $p.Path
  # A normal close first, so the page's storage is written out (a forced kill can lose the last localStorage write).
  taskkill /IM chrome.exe 2>$null | Out-Null
  Start-Sleep -Seconds 6
  taskkill /F /IM chrome.exe /T 2>$null | Out-Null
  Start-Sleep -Seconds 1
  $script:p = Start-Process -FilePath $exe -ArgumentList @("--user-data-dir=C:/Users/ybouane/melon-port/sbw-ud", "--remote-debugging-port=9333") -PassThru
  Start-Sleep -Seconds 10
}
# Seeded through localStorage; the UI's own writes are held off until the relaunch reads it.
function Seed([string]$fix) {
  Note (Eval "(() => { const set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k !== 'melon.shell.tabs') set.call(this, k, v); }; const s = JSON.parse(atob('eyJ0YWJzIjogW3siaWQiOiAiZmF2MCIsICJzcGFjZSI6ICIxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExMTEiLCAidXJsIjogImh0dHBzOi8vZXhhbXBsZS5jb20vIiwgInRpdGxlIjogIkV4YW1wbGUgRG9tYWluIiwgImZhdm9yaXRlIjogdHJ1ZSwgImhvbWUiOiAiaHR0cHM6Ly9leGFtcGxlLmNvbS8iLCAiYXNsZWVwIjogdHJ1ZX0sIHsiaWQiOiAiZmF2MSIsICJzcGFjZSI6ICIxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExMTEiLCAidXJsIjogImh0dHBzOi8vZXhhbXBsZS5uZXQvIiwgInRpdGxlIjogIkV4YW1wbGUgTmV0IiwgImZhdm9yaXRlIjogdHJ1ZSwgImhvbWUiOiAiaHR0cHM6Ly9leGFtcGxlLm5ldC8iLCAiYXNsZWVwIjogdHJ1ZX0sIHsiaWQiOiAiZmF2MiIsICJzcGFjZSI6ICIxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExMTEiLCAidXJsIjogImh0dHBzOi8vZXhhbXBsZS5vcmcvIiwgInRpdGxlIjogIkV4YW1wbGUgT3JnIiwgImZhdm9yaXRlIjogdHJ1ZSwgImhvbWUiOiAiaHR0cHM6Ly9leGFtcGxlLm9yZy8iLCAiYXNsZWVwIjogdHJ1ZX0sIHsiaWQiOiAic3BlYyIsICJzcGFjZSI6ICIxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExMTEiLCAidXJsIjogImh0dHBzOi8vZXhhbXBsZS5jb20vc3BlYyIsICJ0aXRsZSI6ICJTcGVjIiwgInBpbm5lZCI6IHRydWUsICJob21lIjogImh0dHBzOi8vZXhhbXBsZS5jb20vc3BlYyIsICJmb2xkZXIiOiAiZjIiLCAiYXNsZWVwIjogdHJ1ZX0sIHsiaWQiOiAiZG9jcyIsICJzcGFjZSI6ICIxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExMTEiLCAidXJsIjogImh0dHBzOi8vZXhhbXBsZS5vcmcvZG9jcyIsICJ0aXRsZSI6ICJEb2NzIEhvbWUiLCAicGlubmVkIjogdHJ1ZSwgImhvbWUiOiAiaHR0cHM6Ly9leGFtcGxlLm9yZy9kb2NzIiwgImZvbGRlciI6ICJmMSIsICJhc2xlZXAiOiB0cnVlfSwgeyJpZCI6ICJhd2F5IiwgInNwYWNlIjogIjExMTExMTExLTExMTEtNDExMS04MTExLTExMTExMTExMTExMSIsICJ1cmwiOiAiaHR0cHM6Ly9leGFtcGxlLm5ldC8iLCAidGl0bGUiOiAiRXhhbXBsZSBOZXQiLCAicGlubmVkIjogdHJ1ZSwgImhvbWUiOiAiaHR0cHM6Ly9leGFtcGxlLm5ldC8iLCAiYXNsZWVwIjogdHJ1ZX0sIHsiaWQiOiAicmVuIiwgInNwYWNlIjogIjExMTExMTExLTExMTEtNDExMS04MTExLTExMTExMTExMTExMSIsICJ1cmwiOiAiaHR0cHM6Ly9leGFtcGxlLmNvbS9yZW5hbWVkIiwgInRpdGxlIjogIkV4YW1wbGUgRG9tYWluIiwgIm5hbWUiOiAiTXkgUmVuYW1lZCBUYWIiLCAicGlubmVkIjogdHJ1ZSwgImhvbWUiOiAiaHR0cHM6Ly9leGFtcGxlLmNvbS9yZW5hbWVkIiwgImFzbGVlcCI6IHRydWV9LCB7ImlkIjogInRBIiwgInNwYWNlIjogIjExMTExMTExLTExMTEtNDExMS04MTExLTExMTExMTExMTExMSIsICJ1cmwiOiAiaHR0cHM6Ly9leGFtcGxlLmNvbS9hIiwgInRpdGxlIjogIlRvZGF5IEEifSwgeyJpZCI6ICJ0QiIsICJzcGFjZSI6ICIxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExMTEiLCAidXJsIjogImh0dHBzOi8vZXhhbXBsZS5jb20vYiIsICJ0aXRsZSI6ICJUb2RheSBCIn0sIHsiaWQiOiAidEMiLCAic3BhY2UiOiAiMTExMTExMTEtMTExMS00MTExLTgxMTEtMTExMTExMTExMTExIiwgInVybCI6ICJodHRwczovL2V4YW1wbGUuY29tL2MiLCAidGl0bGUiOiAiVG9kYXkgQyJ9LCB7ImlkIjogInREIiwgInNwYWNlIjogIjExMTExMTExLTExMTEtNDExMS04MTExLTExMTExMTExMTExMSIsICJ1cmwiOiAiaHR0cHM6Ly9leGFtcGxlLmNvbS9kIiwgInRpdGxlIjogIlRvZGF5IEQifSwgeyJpZCI6ICJ0RSIsICJzcGFjZSI6ICIxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExMTEiLCAidXJsIjogImh0dHBzOi8vZXhhbXBsZS5jb20vZSIsICJ0aXRsZSI6ICJUb2RheSBFIn0sIHsiaWQiOiAidEYiLCAic3BhY2UiOiAiMTExMTExMTEtMTExMS00MTExLTgxMTEtMTExMTExMTExMTExIiwgInVybCI6ICJodHRwczovL2V4YW1wbGUuY29tL2YiLCAidGl0bGUiOiAiVG9kYXkgRiJ9LCB7ImlkIjogIncwIiwgInNwYWNlIjogIjIyMjIyMjIyLTIyMjItNDIyMi04MjIyLTIyMjIyMjIyMjIyMiIsICJ1cmwiOiAiaHR0cHM6Ly9leGFtcGxlLm9yZy93MCIsICJ0aXRsZSI6ICJXb3JrIHRhYiAxIn0sIHsiaWQiOiAidzEiLCAic3BhY2UiOiAiMjIyMjIyMjItMjIyMi00MjIyLTgyMjItMjIyMjIyMjIyMjIyIiwgInVybCI6ICJodHRwczovL2V4YW1wbGUub3JnL3cxIiwgInRpdGxlIjogIldvcmsgdGFiIDIifSwgeyJpZCI6ICJ3MiIsICJzcGFjZSI6ICIyMjIyMjIyMi0yMjIyLTQyMjItODIyMi0yMjIyMjIyMjIyMjIiLCAidXJsIjogImh0dHBzOi8vZXhhbXBsZS5vcmcvdzIiLCAidGl0bGUiOiAiV29yayB0YWIgMyJ9LCB7ImlkIjogInczIiwgInNwYWNlIjogIjIyMjIyMjIyLTIyMjItNDIyMi04MjIyLTIyMjIyMjIyMjIyMiIsICJ1cmwiOiAiaHR0cHM6Ly9leGFtcGxlLm9yZy93MyIsICJ0aXRsZSI6ICJXb3JrIHRhYiA0In0sIHsiaWQiOiAidzQiLCAic3BhY2UiOiAiMjIyMjIyMjItMjIyMi00MjIyLTgyMjItMjIyMjIyMjIyMjIyIiwgInVybCI6ICJodHRwczovL2V4YW1wbGUub3JnL3c0IiwgInRpdGxlIjogIldvcmsgdGFiIDUifSwgeyJpZCI6ICJ3NSIsICJzcGFjZSI6ICIyMjIyMjIyMi0yMjIyLTQyMjItODIyMi0yMjIyMjIyMjIyMjIiLCAidXJsIjogImh0dHBzOi8vZXhhbXBsZS5vcmcvdzUiLCAidGl0bGUiOiAiV29yayB0YWIgNiJ9LCB7ImlkIjogInc2IiwgInNwYWNlIjogIjIyMjIyMjIyLTIyMjItNDIyMi04MjIyLTIyMjIyMjIyMjIyMiIsICJ1cmwiOiAiaHR0cHM6Ly9leGFtcGxlLm9yZy93NiIsICJ0aXRsZSI6ICJXb3JrIHRhYiA3In0sIHsiaWQiOiAidzciLCAic3BhY2UiOiAiMjIyMjIyMjItMjIyMi00MjIyLTgyMjItMjIyMjIyMjIyMjIyIiwgInVybCI6ICJodHRwczovL2V4YW1wbGUub3JnL3c3IiwgInRpdGxlIjogIldvcmsgdGFiIDgifSwgeyJpZCI6ICJ3OCIsICJzcGFjZSI6ICIyMjIyMjIyMi0yMjIyLTQyMjItODIyMi0yMjIyMjIyMjIyMjIiLCAidXJsIjogImh0dHBzOi8vZXhhbXBsZS5vcmcvdzgiLCAidGl0bGUiOiAiV29yayB0YWIgOSJ9LCB7ImlkIjogInc5IiwgInNwYWNlIjogIjIyMjIyMjIyLTIyMjItNDIyMi04MjIyLTIyMjIyMjIyMjIyMiIsICJ1cmwiOiAiaHR0cHM6Ly9leGFtcGxlLm9yZy93OSIsICJ0aXRsZSI6ICJXb3JrIHRhYiAxMCJ9LCB7ImlkIjogIncxMCIsICJzcGFjZSI6ICIyMjIyMjIyMi0yMjIyLTQyMjItODIyMi0yMjIyMjIyMjIyMjIiLCAidXJsIjogImh0dHBzOi8vZXhhbXBsZS5vcmcvdzEwIiwgInRpdGxlIjogIldvcmsgdGFiIDExIn0sIHsiaWQiOiAidzExIiwgInNwYWNlIjogIjIyMjIyMjIyLTIyMjItNDIyMi04MjIyLTIyMjIyMjIyMjIyMiIsICJ1cmwiOiAiaHR0cHM6Ly9leGFtcGxlLm9yZy93MTEiLCAidGl0bGUiOiAiV29yayB0YWIgMTIifSwgeyJpZCI6ICJ3MTIiLCAic3BhY2UiOiAiMjIyMjIyMjItMjIyMi00MjIyLTgyMjItMjIyMjIyMjIyMjIyIiwgInVybCI6ICJodHRwczovL2V4YW1wbGUub3JnL3cxMiIsICJ0aXRsZSI6ICJXb3JrIHRhYiAxMyJ9LCB7ImlkIjogIncxMyIsICJzcGFjZSI6ICIyMjIyMjIyMi0yMjIyLTQyMjItODIyMi0yMjIyMjIyMjIyMjIiLCAidXJsIjogImh0dHBzOi8vZXhhbXBsZS5vcmcvdzEzIiwgInRpdGxlIjogIldvcmsgdGFiIDE0In0sIHsiaWQiOiAidzE0IiwgInNwYWNlIjogIjIyMjIyMjIyLTIyMjItNDIyMi04MjIyLTIyMjIyMjIyMjIyMiIsICJ1cmwiOiAiaHR0cHM6Ly9leGFtcGxlLm9yZy93MTQiLCAidGl0bGUiOiAiV29yayB0YWIgMTUifSwgeyJpZCI6ICJ3MTUiLCAic3BhY2UiOiAiMjIyMjIyMjItMjIyMi00MjIyLTgyMjItMjIyMjIyMjIyMjIyIiwgInVybCI6ICJodHRwczovL2V4YW1wbGUub3JnL3cxNSIsICJ0aXRsZSI6ICJXb3JrIHRhYiAxNiJ9LCB7ImlkIjogIncxNiIsICJzcGFjZSI6ICIyMjIyMjIyMi0yMjIyLTQyMjItODIyMi0yMjIyMjIyMjIyMjIiLCAidXJsIjogImh0dHBzOi8vZXhhbXBsZS5vcmcvdzE2IiwgInRpdGxlIjogIldvcmsgdGFiIDE3In0sIHsiaWQiOiAidzE3IiwgInNwYWNlIjogIjIyMjIyMjIyLTIyMjItNDIyMi04MjIyLTIyMjIyMjIyMjIyMiIsICJ1cmwiOiAiaHR0cHM6Ly9leGFtcGxlLm9yZy93MTciLCAidGl0bGUiOiAiV29yayB0YWIgMTgifSwgeyJpZCI6ICJ3MTgiLCAic3BhY2UiOiAiMjIyMjIyMjItMjIyMi00MjIyLTgyMjItMjIyMjIyMjIyMjIyIiwgInVybCI6ICJodHRwczovL2V4YW1wbGUub3JnL3cxOCIsICJ0aXRsZSI6ICJXb3JrIHRhYiAxOSJ9LCB7ImlkIjogIncxOSIsICJzcGFjZSI6ICIyMjIyMjIyMi0yMjIyLTQyMjItODIyMi0yMjIyMjIyMjIyMjIiLCAidXJsIjogImh0dHBzOi8vZXhhbXBsZS5vcmcvdzE5IiwgInRpdGxlIjogIldvcmsgdGFiIDIwIn0sIHsiaWQiOiAidzIwIiwgInNwYWNlIjogIjIyMjIyMjIyLTIyMjItNDIyMi04MjIyLTIyMjIyMjIyMjIyMiIsICJ1cmwiOiAiaHR0cHM6Ly9leGFtcGxlLm9yZy93MjAiLCAidGl0bGUiOiAiV29yayB0YWIgMjEifSwgeyJpZCI6ICJ3MjEiLCAic3BhY2UiOiAiMjIyMjIyMjItMjIyMi00MjIyLTgyMjItMjIyMjIyMjIyMjIyIiwgInVybCI6ICJodHRwczovL2V4YW1wbGUub3JnL3cyMSIsICJ0aXRsZSI6ICJXb3JrIHRhYiAyMiJ9LCB7ImlkIjogIncyMiIsICJzcGFjZSI6ICIyMjIyMjIyMi0yMjIyLTQyMjItODIyMi0yMjIyMjIyMjIyMjIiLCAidXJsIjogImh0dHBzOi8vZXhhbXBsZS5vcmcvdzIyIiwgInRpdGxlIjogIldvcmsgdGFiIDIzIn0sIHsiaWQiOiAidzIzIiwgInNwYWNlIjogIjIyMjIyMjIyLTIyMjItNDIyMi04MjIyLTIyMjIyMjIyMjIyMiIsICJ1cmwiOiAiaHR0cHM6Ly9leGFtcGxlLm9yZy93MjMiLCAidGl0bGUiOiAiV29yayB0YWIgMjQifSwgeyJpZCI6ICJ3MjQiLCAic3BhY2UiOiAiMjIyMjIyMjItMjIyMi00MjIyLTgyMjItMjIyMjIyMjIyMjIyIiwgInVybCI6ICJodHRwczovL2V4YW1wbGUub3JnL3cyNCIsICJ0aXRsZSI6ICJXb3JrIHRhYiAyNSJ9LCB7ImlkIjogIncyNSIsICJzcGFjZSI6ICIyMjIyMjIyMi0yMjIyLTQyMjItODIyMi0yMjIyMjIyMjIyMjIiLCAidXJsIjogImh0dHBzOi8vZXhhbXBsZS5vcmcvdzI1IiwgInRpdGxlIjogIldvcmsgdGFiIDI2In1dLCAic3BhY2UiOiAiMTExMTExMTEtMTExMS00MTExLTgxMTEtMTExMTExMTExMTExIiwgImFjdGl2ZSI6IHsiMTExMTExMTEtMTExMS00MTExLTgxMTEtMTExMTExMTExMTExIjogInRDIiwgIjIyMjIyMjIyLTIyMjItNDIyMi04MjIyLTIyMjIyMjIyMjIyMiI6ICJ3MSJ9LCAic3BsaXRzIjogW10sICJmb2xkZXJzIjogW3siaWQiOiAiZjEiLCAic3BhY2UiOiAiMTExMTExMTEtMTExMS00MTExLTgxMTEtMTExMTExMTExMTExIiwgIm5hbWUiOiAiRG9jcyJ9LCB7ImlkIjogImYyIiwgInNwYWNlIjogIjExMTExMTExLTExMTEtNDExMS04MTExLTExMTExMTExMTExMSIsICJuYW1lIjogIlNwZWNzIiwgInBhcmVudCI6ICJmMSJ9XSwgImFyY2hpdmUiOiBbXX0=')); $fix; set.call(localStorage, 'melon.shell.tabs', JSON.stringify(s)); set.call(localStorage, 'melon.sidebarWidth', '240'); return 'seeded'; })()")
  Start-Sleep -Seconds 3
  Relaunch
}
Seed ""
Note (Eval "JSON.stringify([...document.querySelectorAll('.sb-head, .sidebar li.row')].slice(0, 4).map(e => { const r = e.getBoundingClientRect(); return [e.className, Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; }))")
State "rect"
Start-Sleep -Seconds 6
Move-To 700 400; Start-Sleep -Milliseconds 500; Shot "00-rest"
Move-To 100 508; Start-Sleep -Milliseconds 600; Shot "01-row-hover"
Move-To 100 396; Start-Sleep -Milliseconds 600; Shot "02-divider-hover"
Click 100 589; Start-Sleep -Milliseconds 40; Shot "03-pill-mid"; Start-Sleep -Milliseconds 800; Shot "04-pill-after"
KeyDown 0x11; Click 100 468; Click 100 631; KeyUp 0x11; Start-Sleep -Milliseconds 600; Shot "05-multi"
Keys "{ESC}"; Start-Sleep -Milliseconds 500
Click 100 203; Start-Sleep -Milliseconds 30; Shot "06-folder-close-mid"; Start-Sleep -Milliseconds 600; Shot "07-folder-closed"
Click 100 203; Start-Sleep -Milliseconds 30; Shot "08-folder-open-mid"; Start-Sleep -Milliseconds 600
Click 100 589; Start-Sleep -Milliseconds 1200; Click 100 589; Start-Sleep -Milliseconds 800; Shot "09-rename"
Keys "{ESC}"; Start-Sleep -Milliseconds 600
Seed "const t = s.tabs.find(t => t.id === 'away'); t.url = 'https://example.net/away'; t.title = 'Away Page'; delete t.asleep"
Move-To 100 326; Start-Sleep -Milliseconds 500; Shot "10-away-row"; Move-To 23 326; Start-Sleep -Milliseconds 600; Shot "11-away-icon-hover"
Move-To 700 400; Start-Sleep -Milliseconds 300
MDown 100 672; Glide 100 672 100 455; Start-Sleep -Milliseconds 500; Shot "12-dropbar"
Glide 100 455 100 508; Start-Sleep -Milliseconds 600; Shot "13-splithint"
Glide 100 508 100 672; Start-Sleep -Milliseconds 400; MUp; Start-Sleep -Milliseconds 800
MDown 100 672; Glide 100 672 100 453; MUp; Start-Sleep -Milliseconds 40; Shot "14-listmove-mid"; Start-Sleep -Milliseconds 800; Shot "15-listmove-after"
MDown 45 69; Glide 45 69 201 69; Start-Sleep -Milliseconds 80; Shot "16-fav-reorder-mid"; Start-Sleep -Milliseconds 600; Shot "17-fav-reorder"
Glide 201 69 45 69; Start-Sleep -Milliseconds 500; MUp; Start-Sleep -Milliseconds 800
MDown 247 600; Glide 247 600 307 600; MUp; Start-Sleep -Milliseconds 600; Shot "18-resized"
DoubleClick 306 600; Start-Sleep -Milliseconds 600
Click 120 738; Start-Sleep -Milliseconds 1500; Shot "19-work"
Wheel 100 400 -15; Start-Sleep -Milliseconds 1000; Shot "20-totab"
Click 223 28; Start-Sleep -Milliseconds 80; Shot "21-collapse-mid"; Start-Sleep -Milliseconds 1000; Shot "22-collapsed"
Move-To 300 400; Start-Sleep -Milliseconds 300; Move-To 5 400; Start-Sleep -Milliseconds 70; Shot "23-float-mid"; Start-Sleep -Milliseconds 600; Shot "24-float"
Move-To 600 400; Start-Sleep -Milliseconds 700; Shot "25-float-gone"
Click 59 28; Start-Sleep -Milliseconds 120; Shot "26-show-mid"; Start-Sleep -Milliseconds 800; Shot "27-shown-again"
