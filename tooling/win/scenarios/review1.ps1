# Review sweep of the main surfaces on a profile that finished the first-run guide.
Clear-Overlays
Start-Sleep -Seconds 8
Shot "r0-start"
Click 700 400; Start-Sleep -Milliseconds 400
Keys "^t"; Start-Sleep -Seconds 1; Keys "example.com{ENTER}"; Start-Sleep -Seconds 4; Shot "r1-page"
Keys "^l"; Start-Sleep -Seconds 1; Keys "exam"; Start-Sleep -Seconds 2; Shot "r2-cmdbar"
Keys "{ESC}"; Start-Sleep -Milliseconds 600
Click 190 29; Start-Sleep -Seconds 1; Shot "r3-burger"
Keys "{ESC}"; Start-Sleep -Milliseconds 500
Click 700 400; Keys "^,"; Start-Sleep -Seconds 2; Shot "r4-settings"
Click 620 375; Start-Sleep -Seconds 2; Shot "r5-appearance"
Keys "{ESC}"; Start-Sleep -Milliseconds 600
RightClick 120 200; Start-Sleep -Seconds 1; Shot "r6-tabmenu"
Keys "{ESC}"; Start-Sleep -Milliseconds 500
