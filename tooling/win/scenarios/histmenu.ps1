# Back's history list: right-click, then a long press (Toolbar useHistoryMenu).
Clear-Overlays
Start-Sleep -Seconds 8
Click 120 600; Start-Sleep -Milliseconds 500
Keys "^t"; Start-Sleep -Seconds 1; Keys "example.com{ENTER}"; Start-Sleep -Seconds 4
Keys "^l"; Start-Sleep -Seconds 1; Keys "example.net{ENTER}"; Start-Sleep -Seconds 4
Keys "^l"; Start-Sleep -Seconds 1; Keys "www.iana.org{ENTER}"; Start-Sleep -Seconds 5
RightClick 268 29; Start-Sleep -Seconds 1; Shot "h1-back-rightclick"
Keys "{ESC}"; Start-Sleep -Milliseconds 600
Move-To 268 29; [Drive.N]::mouse_event(2, 0, 0, 0, 0); Start-Sleep -Milliseconds 900; Shot "h2-back-longpress"; [Drive.N]::mouse_event(4, 0, 0, 0, 0); Start-Sleep -Milliseconds 500
Shot "h3-after-release"
