# The page context menu has no dead "Open in reading mode" entry.
Clear-Overlays
Start-Sleep -Seconds 8
Click 600 20; Keys "^t"; Start-Sleep -Seconds 2; Keys "http://127.0.0.1:8099/notify.html{ENTER}"; Start-Sleep -Seconds 4
RightClick 700 400; Start-Sleep -Seconds 2; Shot "c01-page-menu"
