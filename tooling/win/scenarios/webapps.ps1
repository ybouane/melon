Clear-Overlays
Start-Sleep -Seconds 4
Click 600 20; Keys "^t"; Start-Sleep -Seconds 2; Keys "https://example.com{ENTER}"; Start-Sleep -Seconds 4
Click 188 24; Start-Sleep -Seconds 1; Keys "f"; Keys "i"; Keys "i"; Keys "{ENTER}"; Start-Sleep -Seconds 4
Click 886 162; Start-Sleep -Seconds 4
Click 188 24; Start-Sleep -Seconds 1; Keys "f"; Keys "w"; Start-Sleep -Milliseconds 500; Keys "{RIGHT}"; Start-Sleep -Seconds 1; Shot "w0-webapps"
Keys "{ESC}"; Keys "{ESC}"; Keys "{ESC}"; Keys "{ESC}"; Start-Sleep -Seconds 1
Click 188 24; Start-Sleep -Seconds 1; Keys "h"; Keys "{RIGHT}"; Start-Sleep -Seconds 1; Shot "h1-history"
Keys "{ESC}"; Keys "{ESC}"
