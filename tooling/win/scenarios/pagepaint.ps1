# Does the page area paint under the glass material? Shots after the load, and after the page is clicked.
Clear-Overlays
Start-Sleep -Seconds 4
Shot "p0"
Start-Sleep -Seconds 5
Shot "p1"
Click 800 500
Start-Sleep -Seconds 2
Shot "p2"
