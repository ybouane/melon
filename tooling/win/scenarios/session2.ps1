# After a restart the tab still goes Back (to example.com).
Clear-Overlays
Start-Sleep -Seconds 6
Shot "s1-restored"
Click 700 400; Keys "%{LEFT}"; Start-Sleep -Seconds 3
Shot "s2-back"
Click 1035 28; Start-Sleep -Seconds 2
Click 1022 438; Start-Sleep -Seconds 2; Shot "s3-controls-more"
Keys "{ESC}"; Start-Sleep -Milliseconds 500
