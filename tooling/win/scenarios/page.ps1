# Things a page needs from the browser: its context menu, dialogs, permissions, downloads.
Clear-Overlays
Start-Sleep -Seconds 6
Click 600 20; Keys "^t"; Keys "file:///C:/Users/ybouane/probe.html{ENTER}"; Start-Sleep -Seconds 3
RightClick 500 300; Start-Sleep -Seconds 1; Shot "c01-contextmenu"
Keys "{ESC}"; Start-Sleep -Seconds 1
Click 295 227; Start-Sleep -Seconds 2; Shot "c02-geo"
Click 1123 176; Start-Sleep -Seconds 2; Shot "c02a-after"
Click 391 227; Start-Sleep -Seconds 2; Shot "c02b-notify"
Click 1123 176; Start-Sleep -Seconds 2
Click 341 227; Start-Sleep -Seconds 2; Shot "c03-alert"
Keys "{ENTER}"; Start-Sleep -Seconds 1; Shot "c03a-after"
