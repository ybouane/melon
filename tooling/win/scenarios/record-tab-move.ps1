# A tab recording while the window is moved and resized with real mouse input (200% VM): the clip must keep showing the tab (its
# own frames, a ticking counter on a coloured page), not the screen rectangle it started on. The file is in Videos; check its frames.
# Run with WINREC_ARGS="--remote-debugging-port=9333 --enable-logging=stderr".
Skip-Guide
[void](Eval "localStorage.setItem('melon.record.systemAudio', '0')")
Clear-Overlays
$html = "$env:USERPROFILE\clock.html"
'<title>clock</title><body style="margin:0;font:700 90px sans-serif;color:#fff"><div id=b style="height:100vh;padding:20px;box-sizing:border-box"><div id=t></div><div>TAB CLIP</div></div><script>const t0=performance.now();setInterval(()=>{const s=((performance.now()-t0)/1000);t.textContent=s.toFixed(1)+" s";b.style.background="hsl("+((s*60)%360)+",70%,40%)"},50)</script>' | Set-Content -Encoding utf8 $html
function Press([string]$label) { Eval "(() => { const b = [...document.querySelectorAll('button')].find((x) => (x.getAttribute('aria-label') || x.textContent || '').trim().startsWith('$label')); if (b) b.click(); return !!b; })()" }
function DragAbs([int]$sx, [int]$sy, [int]$ex, [int]$ey) {
  [void][Drive.N]::SetCursorPos($sx, $sy); Start-Sleep -Milliseconds 250
  [Drive.N]::mouse_event(2, 0, 0, 0, 0); Start-Sleep -Milliseconds 150
  foreach ($i in 1..16) { [void][Drive.N]::SetCursorPos($sx + [int](($ex - $sx) * $i / 16), $sy + [int](($ey - $sy) * $i / 16)); [Drive.N]::mouse_event(1, 0, 0, 0, 0); Start-Sleep -Milliseconds 50 }
  [Drive.N]::mouse_event(4, 0, 0, 0, 0); Start-Sleep -Milliseconds 800
}
Click 600 20; Keys "^t"; Keys "file:///C:/Users/ybouane/clock.html{ENTER}"; Start-Sleep -Seconds 3
State "before"
Note ("controls: " + (Eval "(() => { document.querySelector('.page-controls').click(); return true; })()")); Start-Sleep -Seconds 1
Note ("record: " + (Press "Record")); Start-Sleep -Seconds 2
Note ("tab: " + (Press "Tab")); Start-Sleep -Seconds 4; Shot "m0-recording"
# moved by its toolbar band (an empty spot between the buttons), real mouse input
Drag 240 23 100 80; State "moved"; Shot "m1-moved"
# resized by the keyboard (Win+Left snaps it to the left half, Win+Up maximises, Win+Down restores): the window's edges did not take
# an injected drag in this VM (State shows no change), the keyboard is real input too
function WinKey([byte]$vk) { KeyDown 0x5B; KeyDown $vk; KeyUp $vk; KeyUp 0x5B; Start-Sleep -Seconds 2 }
WinKey 0x25; State "snapped-left"; Shot "m2-snapped-left"
WinKey 0x26; State "maximised"; Shot "m3-maximised"
WinKey 0x28; State "restored"; Shot "m4-restored"
Start-Sleep -Seconds 3
[void][Drive.N]::SetCursorPos(1130, 76); Start-Sleep -Milliseconds 400; [Drive.N]::mouse_event(2, 0, 0, 0, 0); Start-Sleep -Milliseconds 120; [Drive.N]::mouse_event(4, 0, 0, 0, 0)
Start-Sleep -Seconds 8; Shot "m5-stopped"
