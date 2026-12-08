# Does the page area paint under the glass material? One shot after the load, one after the page is clicked.
Clear-Overlays
Start-Sleep -Seconds 8
Shot "p1"
Click 800 500
Start-Sleep -Seconds 2
Shot "p2"
