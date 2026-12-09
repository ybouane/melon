# Audit round 2 (coordinates at 100 %, scaled by drive.ps1): password banner, page context menu, split menu + drag to edge, new window.
Clear-Overlays
Start-Sleep -Seconds 8
Click 600 20; Keys "^t"; Start-Sleep -Seconds 2; Keys "http://127.0.0.1:8099/login.html{ENTER}"; Start-Sleep -Seconds 4
Click 362 116; Keys "alice"; Keys "{TAB}"; Keys "s3cret-pass"; Click 307 198; Start-Sleep -Seconds 3; Shot "e01-save-banner"
RightClick 700 500; Start-Sleep -Seconds 1; Shot "e02-page-menu"; Keys "{ESC}"; Start-Sleep -Seconds 1
Click 1009 24; Start-Sleep -Seconds 1; Shot "e03-split-menu"
Click 1040 70; Start-Sleep -Seconds 3; Shot "e04-split-right"
Keys "^n"; Start-Sleep -Seconds 4; Shot "e05-new-window"
Start-Sleep -Seconds 5; Shot "e06-new-window-later"
