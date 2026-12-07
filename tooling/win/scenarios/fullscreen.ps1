# A page asking for full screen (the click is the gesture it needs) fills the window edge to edge; Esc puts it back.
Clear-Overlays
Start-Sleep -Seconds 8
Click 700 400; Start-Sleep -Milliseconds 500
Keys "^t"; Start-Sleep -Seconds 1
Keys "data:text/html,<button onclick=document.body.requestFullscreen{(}{)} style=font-size:60px>FS</button>{ENTER}"; Start-Sleep -Seconds 3
Shot "f0-page"
Click 298 97; Start-Sleep -Seconds 2; Shot "f1-fullscreen"
Keys "{ESC}"; Start-Sleep -Seconds 2; Shot "f2-exit"
