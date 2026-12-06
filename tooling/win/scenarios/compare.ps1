# Fresh states for the side-by-side with the macOS app: command bar (empty and typed), tab menu.
Clear-Overlays
Start-Sleep -Seconds 6
Click 662 28; Start-Sleep -Seconds 1; Shot "c1-bar"
Keys "{ESC}"; Start-Sleep -Milliseconds 500
Click 662 28; Start-Sleep -Seconds 1; Keys "git"; Start-Sleep -Seconds 1; Shot "c2-bar-typed"
Keys "{ESC}"; Start-Sleep -Milliseconds 500
RightClick 60 170; Start-Sleep -Seconds 1; Shot "c3-tabmenu"
Keys "{ESC}"; Click 60 128; Start-Sleep -Seconds 3; Shot "c4-start"
Click 90 128; Start-Sleep -Seconds 1; Keys "example.com{ENTER}"; Start-Sleep -Seconds 4
Click 60 128; Start-Sleep -Seconds 2; Shot "c5-second"
