# A Space with a folder, made from the sidebar; its tools work in that folder. Closing the window ends the Core.
Clear-Overlays
Start-Sleep -Seconds 6
Click 600 20
# The footer's + (New Space) follows the Spaces there already are.
Click 62 736; Start-Sleep -Seconds 1; Shot "s01-form"
Keys "Demo{TAB}C:\Users\ybouane\demo-app{ENTER}"; Start-Sleep -Seconds 3; Shot "s02-space"
Keys "^t"; Start-Sleep -Seconds 1; Click 832 235; Start-Sleep -Seconds 6; Shot "s03-files"
Keys "^t"; Start-Sleep -Seconds 1; Click 367 235; Start-Sleep -Seconds 6; Shot "s04-terminal"
$r = Rect; Click (($r.Right - $r.Left) - 27) 24; Start-Sleep -Seconds 12
Note "exited=$($p.HasExited) node=$(@(Get-Process node -ErrorAction SilentlyContinue).Count) chrome=$(@(Get-Process chrome -ErrorAction SilentlyContinue).Count)"
