# Recording (Batch 15): page controls ▸ Record, the record chooser, the HUD while a tab records, Stop, the video studio.
Clear-Overlays
Start-Sleep -Seconds 4
Click 600 20; Keys "^t"; Keys "https://example.com{ENTER}"; Start-Sleep -Seconds 4
Click 1035 29; Start-Sleep -Seconds 2; Shot "r0-controls"
Click 923 77; Start-Sleep -Seconds 2; Shot "r1-record-chooser"
Click 441 249; Start-Sleep -Seconds 4; Shot "r2-hud"
Move-To 700 400; Start-Sleep -Seconds 2; Shot "r3-hud-later"
Click 1035 29; Start-Sleep -Seconds 2; Shot "r4-controls-recording"
Keys "{ESC}"; Start-Sleep -Seconds 1
[void][Drive.N]::SetCursorPos(782, 38); Start-Sleep -Milliseconds 300; Shot "r5-hud-hover"
[Drive.N]::mouse_event(2, 0, 0, 0, 0); Start-Sleep -Milliseconds 60; [Drive.N]::mouse_event(4, 0, 0, 0, 0)
Start-Sleep -Seconds 8; Shot "r6-studio"
