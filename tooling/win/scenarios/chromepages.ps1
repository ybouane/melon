Clear-Overlays
Start-Sleep -Seconds 8
Click 600 20
foreach ($n in @("settings","history","extensions","bookmarks")) {
  Keys "^t"; Start-Sleep -Seconds 1; Keys $n; Start-Sleep -Seconds 1; Keys "{ENTER}"; Start-Sleep -Seconds 5; Shot "x-$n"
}
