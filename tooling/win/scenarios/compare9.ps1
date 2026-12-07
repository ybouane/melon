# The find bar, for the side-by-side with macOS. Needs a profile with a web page as the second tab (compare7.ps1's).
Clear-Overlays
Start-Sleep -Seconds 6
Click 80 208; Start-Sleep -Seconds 2; Click 700 400; Start-Sleep -Milliseconds 500
Keys "^f"; Start-Sleep -Seconds 1; Keys "domain"; Start-Sleep -Seconds 1; Shot "k0-find"
