# A quick tour for review: the window, the burger menu, Settings.
Clear-Overlays
Start-Sleep -Seconds 6
Shot "t1-window"
Click 190 29; Start-Sleep -Seconds 1
Shot "t2-burger"
Keys "{ESC}"; Start-Sleep -Milliseconds 500
Click 700 400; Keys "^,"; Start-Sleep -Seconds 2
Shot "t3-settings"
