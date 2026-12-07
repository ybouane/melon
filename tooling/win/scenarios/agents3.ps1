# Third pass: Report a Problem's thank-you (Done at the foot), screenshot/recording tabs not restored after a restart,
# and the agents' seen-state shared between two windows.
function Eval([string]$js, [int]$at = 0) {
  $t = @((Invoke-RestMethod http://127.0.0.1:9333/json) | Where-Object { $_.url -like "chrome://melon-shell*" -and $_.type -eq "page" })[$at]
  $ws = New-Object System.Net.WebSockets.ClientWebSocket
  $ws.ConnectAsync([Uri]$t.webSocketDebuggerUrl, [Threading.CancellationToken]::None).Wait()
  $msg = @{ id = 1; method = "Runtime.evaluate"; params = @{ expression = $js; returnByValue = $true; awaitPromise = $true } } | ConvertTo-Json -Depth 5 -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($msg)
  $ws.SendAsync([ArraySegment[byte]]::new($bytes), [Net.WebSockets.WebSocketMessageType]::Text, $true, [Threading.CancellationToken]::None).Wait()
  $buf = New-Object byte[] 262144; $out = ""
  do { $r = $ws.ReceiveAsync([ArraySegment[byte]]::new($buf), [Threading.CancellationToken]::None); $r.Wait(); $out += [Text.Encoding]::UTF8.GetString($buf, 0, $r.Result.Count) } while (-not $r.Result.EndOfMessage)
  $ws.Dispose()
  return (($out | ConvertFrom-Json).result.result.value)
}
function Relaunch([string[]]$extra = @()) {
  $exe = $p.Path
  taskkill /IM chrome.exe 2>$null | Out-Null
  Start-Sleep -Seconds 6
  taskkill /F /IM chrome.exe /T 2>$null | Out-Null
  Start-Sleep -Seconds 1
  $script:p = Start-Process -FilePath $exe -ArgumentList (@("--user-data-dir=C:/Users/ybouane/melon-port/sbw-ud", "--remote-debugging-port=9333") + $extra) -PassThru
  Start-Sleep -Seconds 12
}
Clear-Overlays
Start-Sleep -Seconds 4

# A screenshot studio and a recording tab in the session: gone after a restart, the rest kept.
Note ("seed: " + (Eval "(() => { const set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k !== 'melon.shell.tabs') set.call(this, k, v); }; const s = JSON.parse(localStorage.getItem('melon.shell.tabs')); const D = s.space; s.tabs.push({ id: 'shot1', space: D, url: 'melon://screenshot/?shot=x&kind=viewport', title: 'Screenshot' }, { id: 'vid1', space: D, url: 'melon://videostudio/?clip=y&fps=30', title: 'Recording' }); s.active[D] = 'shot1'; set.call(localStorage, 'melon.shell.tabs', JSON.stringify(s)); return s.tabs.length; })()"))
Start-Sleep -Seconds 2
Relaunch
Note ("after restart: " + (Eval "JSON.stringify(JSON.parse(localStorage.getItem('melon.shell.tabs')).tabs.map(t => t.url).filter(u => /screenshot|videostudio/.test(u)))") + " tabs=" + (Eval "JSON.parse(localStorage.getItem('melon.shell.tabs')).tabs.length"))
Shot "40-after-restart"

# Two windows: a run shown in the second is seen in the first too.
Click 700 400; Start-Sleep -Milliseconds 400
Keys "^n"; Start-Sleep -Seconds 6
$n = @((Invoke-RestMethod http://127.0.0.1:9333/json) | Where-Object { $_.url -like "chrome://melon-shell*" -and $_.type -eq "page" }).Count
Note "shell windows: $n"
$a = 0; $b = 1
Note (Eval "(() => { __melonBadges.note('x1', 'running', 's'); __melonBadges.note('x2', 'running', 's'); return 'ok'; })()" $a)
Note (Eval "(() => { __melonBadges.note('x1', 'running', 's'); __melonBadges.note('x2', 'running', 's'); __melonBadges.setVisibleRuns(['x1']); return 'ok'; })()" $b)
Start-Sleep -Milliseconds 500
Note ("finished while shown in the other window, first window attention (expect 0): " + (Eval "(() => { __melonBadges.note('x1', 'done', 's'); return __melonBadges.badgeForRun('x1').attention; })()" $a))
Note ("finished while shown nowhere, first window attention (expect 1): " + (Eval "(() => { __melonBadges.note('x2', 'done', 's'); return __melonBadges.badgeForRun('x2').attention; })()" $a))
Note (Eval "(() => { __melonBadges.setVisibleRuns(['x2']); return 'ok'; })()" $b)
Start-Sleep -Milliseconds 500
Note ("seen in the other window, first window attention (expect 0): " + (Eval "__melonBadges.badgeForRun('x2').attention" $a))

# Report a Problem's thank-you.
Relaunch @("--melon-open-feedback=sent")
Start-Sleep -Seconds 4; Shot "20-feedback-sent"
