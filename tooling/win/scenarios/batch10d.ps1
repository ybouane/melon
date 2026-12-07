Clear-Overlays
Start-Sleep -Seconds 4
KeyDown 0x5B; KeyDown 0x4E; KeyUp 0x4E; KeyUp 0x5B; Start-Sleep -Seconds 2; Shot "n1-center"
Keys "{ESC}"; Start-Sleep -Seconds 1
Click 600 20; Keys "^t"; Start-Sleep -Seconds 2; Keys "chrome://settings/appearance{ENTER}"; Start-Sleep -Seconds 5; Shot "s0-settings"
Keys "^t"; Start-Sleep -Seconds 2; Keys "data:application/octet-stream,hello{ENTER}"; Start-Sleep -Seconds 4; Shot "d0-after"
