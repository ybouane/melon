Start-Sleep -Seconds 4
Shot "a0-first"
Click 600 20; Keys "^t"; Start-Sleep -Seconds 2; Keys "https://example.net{ENTER}"; Start-Sleep -Seconds 3
Start-Process ([Environment]::GetFolderPath('Desktop') + '\Example Domain.lnk'); Start-Sleep -Seconds 5; Shot "a1-second"
Click 188 24; Start-Sleep -Seconds 1; Keys "f"; Keys "w"; Start-Sleep -Milliseconds 500; Keys "e"; Start-Sleep -Milliseconds 500; Keys "u"; Start-Sleep -Seconds 5
Note ("shortcut after uninstall: " + (Test-Path ([Environment]::GetFolderPath('Desktop') + '\Example Domain.lnk')))
Click 188 24; Start-Sleep -Seconds 1; Keys "f"; Keys "w"; Start-Sleep -Seconds 1; Shot "a2-uninstalled"
Keys "{ESC}"; Keys "{ESC}"; Keys "{ESC}"
