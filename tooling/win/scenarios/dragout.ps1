# A finished download dragged out of the Downloads panel onto the desktop.
Clear-Overlays
Start-Sleep -Seconds 8
Click 120 600; Start-Sleep -Milliseconds 500
Click 971 24; Start-Sleep -Seconds 2; Shot "d0-panel"
Drag 940 140 -1000 120; Start-Sleep -Seconds 3; Shot "d1-dragged"
