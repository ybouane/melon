# Remote Spaces against this machine's own OpenSSH server (127.0.0.1): the Space editor's Remote Server dialog (host list
# from ~/.ssh/config, first-time host key, password sign-in through the Windows askpass helper, connected), the SSH
# password prompt a connection asks for, the sidebar's connection pill and card, and the approval cards.
# Needs MELON_TEST_SSH_PW (this account's password) in the program's environment; ~/.ssh is put back at the end.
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
  taskkill /IM chrome.exe 2>$null | Out-Null
  Start-Sleep -Seconds 6
  taskkill /F /IM chrome.exe /T 2>$null | Out-Null
  Start-Sleep -Seconds 1
  $script:p = Start-Process -FilePath $exe -ArgumentList (@("--user-data-dir=C:/Users/ybouane/melon-port/rh-ud", "--remote-debugging-port=9333") + $extra) -PassThru
  Start-Sleep -Seconds 12
}
$click = "const clickText = (sel, t) => { const b = [...document.querySelectorAll(sel)].find((x) => x.textContent.trim().startsWith(t)); if (b) b.click(); return !!b; };"

# ~/.ssh with two names for this machine (one for the dialog, one for a Space), the old one kept aside.
$ssh = "$env:USERPROFILE\.ssh"
$had = Test-Path $ssh
if ($had) { Rename-Item $ssh "$ssh.melon-test" }
New-Item -ItemType Directory -Force $ssh | Out-Null
"Host melon-loop`n  HostName 127.0.0.1`n`nHost melon-dialog`n  HostName 127.0.0.1`n`nHost prod-eu-1`n  HostName 203.0.113.10`n  User deploy`n" | Out-File -Encoding ascii "$ssh\config"
$pw = $env:MELON_TEST_SSH_PW | ConvertTo-Json

try {
  Clear-Overlays
  Note ("onboarded: " + (Eval "(() => { localStorage.setItem('melon.onboarded', '1'); return 'ok'; })()"))
  Relaunch @("--melon-edit-space")
  Start-Sleep -Seconds 2
  Note ("dialog: " + (Eval "(() => { __melonSpaceLocation('remote'); return 'ok'; })()"))
  Start-Sleep -Seconds 3; Shot "10-hosts"
  Note ("rows: " + (Eval "[...document.querySelectorAll('.rh-host strong')].map((x) => x.textContent).join(', ')"))
  Note ("pick: " + (Eval "(() => { $click return clickText('.rh-host', 'melon-dialog'); })()"))
  Start-Sleep -Seconds 9; Shot "11-hostkey"
  Note ("status: " + (Eval "document.querySelector('.se-status')?.innerText"))
  Note ("trust: " + (Eval "(() => { $click return clickText('.se-status button', 'Trust and Connect'); })()"))
  Start-Sleep -Seconds 8; Shot "12-password"
  Note ("status: " + (Eval "document.querySelector('.se-status')?.innerText"))
  Note ("sign in: " + (Eval "(() => { $click const i = document.querySelector('.rh-secure'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, $pw); i.dispatchEvent(new Event('input', { bubbles: true })); return new Promise((r) => setTimeout(() => r(clickText('.se-status button', 'Sign In')), 300)); })()"))
  Start-Sleep -Seconds 10; Shot "13-signed-in"
  Note ("status: " + (Eval "document.querySelector('.se-status')?.innerText"))

  # A Space on melon-loop: opening it asks for the password (Cancel: nothing is set up on this machine).
  $f = Get-ChildItem "$env:MELON_HOME\spaces\*\space.json" | Select-Object -First 1
  $j = Get-Content $f.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
  $j | Add-Member -Force -NotePropertyName folder -NotePropertyValue ([pscustomobject]@{ path = "~"; ssh = "melon-loop" })
  taskkill /IM chrome.exe 2>$null | Out-Null; Start-Sleep -Seconds 6; taskkill /F /IM chrome.exe /T 2>$null | Out-Null; Start-Sleep -Seconds 2
  [IO.File]::WriteAllText($f.FullName, ($j | ConvertTo-Json -Depth 20 -Compress))
  Relaunch
  Start-Sleep -Seconds 6; Shot "20-prompt"
  Note ("prompt: " + (Eval "document.querySelector('.ssh-alert')?.innerText"))
  Note ("pill: " + (Eval "document.querySelector('.sb-head .remote')?.getAttribute('aria-label')"))
  Note ("cancel: " + (Eval "(() => { $click return clickText('.ssh-alert button', 'Cancel'); })()"))
  Start-Sleep -Seconds 6
  Note ("pill: " + (Eval "document.querySelector('.sb-head .remote')?.getAttribute('aria-label')"))
  $b = Eval "(() => { const r = document.querySelector('.sb-head .remote').getBoundingClientRect(); return [Math.round((r.left + r.width / 2) * devicePixelRatio), Math.round((r.top + r.height / 2) * devicePixelRatio)].join(','); })()"
  $xy = $b -split ","
  Move-To ([int]$xy[0]) ([int]$xy[1]); Start-Sleep -Seconds 2; Shot "21-pill-card"
  Note ("card: " + (Eval "document.getElementById('conn-tip')?.innerText"))
  Move-To 700 600; Start-Sleep -Seconds 1

  # The approval cards (a pairing device and an MCP client), as the Core sends them.
  Note (Eval "(() => { const t = Date.now() + 120000; melonEvent({ type: 'core.event', event: 'pairing.request', payload: { requestId: 'r1', name: 'Pixel Phone', platform: 'ios', fingerprint: 'x', words: 'maple \u00b7 orbit \u00b7 lantern \u00b7 fig', scopes: ['fs', 'pty', 'agents'], expiresAt: t } }); melonEvent({ type: 'core.event', event: 'agentMcp.pairing', payload: { pairingId: 'm1', label: 'Claude Code', cwd: 'C:\\Users\\you\\app', requestedAt: Date.now(), expiresAt: t } }); return 'sent'; })()")
  Start-Sleep -Seconds 2; Shot "30-cards"
  Note ("cards: " + (Eval "[...document.querySelectorAll('.approval-card strong')].map((x) => x.textContent).join(' | ')"))
  # A password request while the cards show: the alert wins.
  Note (Eval "(() => { melonEvent({ type: 'core.event', event: 'ssh.passwordRequest', payload: { requestId: 'p2', host: 'prod-eu-1', attempt: 2 } }); return 'sent'; })()")
  Start-Sleep -Seconds 3; Shot "31-retry-prompt"
  Note (Eval "(() => { melonEvent({ type: 'core.event', event: 'ssh.passwordSettled', payload: { requestId: 'p2' } }); return new Promise((r) => setTimeout(() => r(document.querySelector('.ssh-alert') ? 'still open' : 'closed'), 500)); })()")

  # Many tabs, the last one active: the list scrolls to it and clips right under the Space's header.
  Note (Eval "(() => { melonEvent({ type: 'core.event', event: 'pairing.resolved', payload: { requestId: 'r1' } }); melonEvent({ type: 'core.event', event: 'agentMcp.pairingResolved', payload: { pairingId: 'm1' } }); return 'resolved'; })()")
  Start-Sleep -Seconds 1
  for ($i = 0; $i -lt 18; $i++) { Keys "^t"; Start-Sleep -Milliseconds 700; Keys "example.com/?$i{ENTER}"; Start-Sleep -Milliseconds 1200 }
  Start-Sleep -Seconds 2
  Note ("list: " + (Eval "(() => { const l = document.querySelector('.sb-list'), h = document.querySelector('.sb-head').getBoundingClientRect(), s = document.querySelector('.sb-scroll').getBoundingClientRect(); const first = [...l.children].find((c) => c.getBoundingClientRect().bottom > s.top); return JSON.stringify({ scrollTop: l.scrollTop, max: l.scrollHeight - l.clientHeight, headBottom: h.bottom, clipTop: s.top, first: first?.className, firstTop: first?.getBoundingClientRect().top }); })()"))
  Shot "40-list-clip"
} finally {
  Remove-Item -Recurse -Force $ssh
  if ($had) { Rename-Item "$ssh.melon-test" $ssh }
}
