# Find in page, zoom, devtools and tab shortcuts, typed while a page has the keyboard.
Clear-Overlays
Start-Sleep -Seconds 8
Click 600 20; Keys "^t"; Start-Sleep -Seconds 2; Keys "file:///C:/Users/ybouane/probe.html{ENTER}"; Start-Sleep -Seconds 4
Click 600 400; Keys "^f"; Start-Sleep -Seconds 1; Keys "pro"; Start-Sleep -Seconds 1; Shot "f01-find"
Keys "{ESC}"; Start-Sleep -Seconds 1
Click 600 400; Keys "^{ADD}"; Keys "^{ADD}"; Start-Sleep -Seconds 1; Shot "f02-zoom"
Keys "^0"; Keys "{F12}"; Start-Sleep -Seconds 5; Shot "f03-devtools"
