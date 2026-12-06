Clear-Overlays
Start-Sleep -Seconds 8
Click 535 548; Start-Sleep -Seconds 2
Click 124 94; Start-Sleep -Seconds 2; Keys "http://127.0.0.1:8099/links.html{ENTER}"; Start-Sleep -Seconds 4
RightClick 124 204; Start-Sleep -Seconds 1; Shot "f01-menu"
Click 194 286; Start-Sleep -Seconds 1; Keys "Work{ENTER}"; Start-Sleep -Seconds 1; Shot "f02-folder"
Click 222 736; Start-Sleep -Seconds 1; Shot "f03-archive-empty"
Keys "{ESC}"; RightClick 140 250; Start-Sleep -Seconds 1; Shot "f04-menu2"
