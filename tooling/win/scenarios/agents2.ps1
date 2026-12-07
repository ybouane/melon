# The second pass of agents.ps1: the file picker, Report a Problem in each state and the check-in.
function Eval([string]$js) {
  $t = (Invoke-RestMethod http://127.0.0.1:9333/json) | Where-Object { $_.url -like "chrome://melon-shell*" } | Select-Object -First 1
  $ws = New-Object System.Net.WebSockets.ClientWebSocket
  $ws.ConnectAsync([Uri]$t.webSocketDebuggerUrl, [Threading.CancellationToken]::None).Wait()
  $msg = @{ id = 1; method = "Runtime.evaluate"; params = @{ expression = $js; returnByValue = $true; awaitPromise = $true } } | ConvertTo-Json -Depth 5 -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($msg)
  $ws.SendAsync([ArraySegment[byte]]::new($bytes), [Net.WebSockets.WebSocketMessageType]::Text, $true, [Threading.CancellationToken]::None).Wait()
  $buf = New-Object byte[] 262144; $out = ""
  do { $r = $ws.ReceiveAsync([ArraySegment[byte]]::new($buf), [Threading.CancellationToken]::None); $r.Wait(); $out += [Text.Encoding]::UTF8.GetString($buf, 0, $r.Result.Count) } while (-not $r.Result.EndOfMessage)
  $ws.Dispose()
  return $out
}
function Value([string]$js) { return ((Eval $js) | ConvertFrom-Json).result.result.value }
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
Click 700 400; Start-Sleep -Milliseconds 400
Keys "^o"; Start-Sleep -Seconds 2; Shot "10-picker"
Keys "{ESC}"; Start-Sleep -Milliseconds 600
# Report a Problem in each state, then the check-in.
foreach ($state in "form", "sending", "sent") {
  Relaunch @("--melon-open-feedback=$state")
  Start-Sleep -Seconds 4; Shot "20-feedback-$state"
}
Relaunch @("--melon-test-checkin")
Start-Sleep -Seconds 4; Shot "30-checkin"
