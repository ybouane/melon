# Batch 16 / 12 next to macOS (macref/sbw-*): the agents' badges (as --melon-test-badges with MELON_TEST_SPLIT=1), Melon's
# file picker over a Space with a folder, Report a Problem (--melon-open-feedback), the day-one check-in
# (--melon-test-checkin), and the sidebar's notices (Core status, crash, cloud notice) set by hand.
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

# A Space with a folder (the Mac's --melon-test-editor-files /tmp/sbwdocs).
$root = "C:/Users/ybouane/melon-port/sbwdocs"
New-Item -ItemType Directory -Force "$root/src", "$root/docs" | Out-Null
"# Demo" | Out-File "$root/README.md"; "{}" | Out-File "$root/package.json"; "" | Out-File "$root/logo.png"; "" | Out-File "$root/notes.txt"; "" | Out-File "$root/src/main.ts"
$docs = Value "(async () => { const list = await __melonCore('spaces.list'); const d = list.find(s => s.name === 'Docs' && s.folder) ?? await __melonCore('spaces.create', { name: 'Docs', icon: '\u{1F349}', folder: { path: '$root' } }); return d.id; })()"
Note "docs space: $docs"

# The badges' tabs: the working agent in a three-way split with two pages, and the finished one below.
$page1 = "data:text/html,<title>GitHub</title><h1>One</h1>"
$page2 = "data:text/html,<title>Docs</title><h1>Two</h1>"
Note (Value "(() => { const set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k !== 'melon.shell.tabs') set.call(this, k, v); }; const D = '$docs'; const s = { tabs: [ { id: 'p1', space: D, url: '$page1', title: 'GitHub' }, { id: 'a1', space: D, url: 'melon://agents/?run=r1', title: 'Agent' }, { id: 'p2', space: D, url: '$page2', title: 'Docs' }, { id: 'a2', space: D, url: 'melon://agents/?run=r2', title: 'Agent' } ], space: D, active: { [D]: 'p1' }, splits: [{ axis: 'horizontal', children: [{ tab: 'p1' }, { tab: 'a1' }, { tab: 'p2' }], fractions: [0.3334, 0.3333, 0.3333] }], folders: [], archive: [] }; set.call(localStorage, 'melon.shell.tabs', JSON.stringify(s)); return 'seeded'; })()")
Start-Sleep -Seconds 2
Relaunch
$js = "(() => { const B = __melonBadges; const D = '$docs'; const ids = [...document.querySelectorAll('.space-switcher [data-space]')].map(e => e.dataset.space).filter(x => x !== D); B.note('r1', 'running', D); B.note('r2', 'running', D); B.note('r2', 'done', D); B.note('r3', 'waiting', ids[0]); B.note('r4', 'running', ids[1]); B.note('r4', 'error', ids[1]); B.note('r5', 'running', ids[2]); return ids.length; })()"
Note ("other spaces: " + (Value $js))
Move-To 700 400; Start-Sleep -Seconds 2; Shot "01-badges"

# The sidebar's notices, set by hand (no Mac hook): restarting Core, the crash row, a cloud notice.
Note (Value "(() => { __melonCoreStatus({ state: 'restarting', attempt: 2, delay: 1.5 }); __melonCrash({ id: 'c1', process: 'browser', message: 'EXC_BAD_ACCESS' }); __melonNotice([{ id: 'n1', title: 'Melon for Windows is here', body: 'Your Spaces, tabs and agents, now on every computer you use.\n\nSign in to sync them.', icon: 'gift', cta: { label: 'Learn More', url: 'https://melon.surf' } }]); return 'ok'; })()")
Start-Sleep -Seconds 1; Shot "02-notices"
Note (Value "(() => { __melonCoreStatus({ state: 'failed', message: 'The Core stopped 5 times in a row. Check the log.' }); __melonNotice([{ id: 'n2', tone: 'warning', title: 'Scheduled maintenance', body: 'Sync pauses Sunday 02:00-03:00 UTC.' }]); return 'ok'; })()")
Start-Sleep -Seconds 1; Shot "03-notices-failed"
Note (Value "(() => { __melonCoreStatus({ state: 'ready' }); __melonCrash(null); __melonNotice([]); return 'ok'; })()")

# The file picker (Ctrl+O in a Space with a folder), the selection moved down, a filter.
Click 700 400; Start-Sleep -Milliseconds 400
Keys "^o"; Start-Sleep -Seconds 2; Shot "10-picker"
Keys "{DOWN}"; Start-Sleep -Milliseconds 600; Shot "11-picker-down"
Keys "re"; Start-Sleep -Seconds 1; Shot "12-picker-filter"
Keys "{ESC}"; Start-Sleep -Milliseconds 600

# Report a Problem in each state, then the check-in.
foreach ($state in "form", "sending", "sent") {
  Relaunch @("--melon-open-feedback=$state")
  Start-Sleep -Seconds 4; Shot "20-feedback-$state"
}
Relaunch @("--melon-test-checkin")
Start-Sleep -Seconds 4; Shot "30-checkin"
