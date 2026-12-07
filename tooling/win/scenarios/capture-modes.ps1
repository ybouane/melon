# The other capture modes (Batch 15): full page, window, element pick; Stop from the page controls; the record chooser.
Clear-Overlays
Start-Sleep -Seconds 4
Click 600 20; Keys "^t"; Keys "https://example.com{ENTER}"; Start-Sleep -Seconds 4
Click 700 450; Keys "^+s"; Start-Sleep -Seconds 2; Click 600 261; Start-Sleep -Seconds 6; Shot "m1-fullpage"
Click 1000 132; Start-Sleep -Seconds 1
Click 700 600; Keys "^+s"; Start-Sleep -Seconds 2; Click 492 261; Start-Sleep -Seconds 6; Shot "m2-window"
Click 1000 132; Start-Sleep -Seconds 1
Click 700 600; Keys "^+s"; Start-Sleep -Seconds 2; Click 815 261; Start-Sleep -Seconds 2
Move-To 700 280; Start-Sleep -Seconds 1; Move-To 705 282; Start-Sleep -Seconds 1; Shot "m3-element-hover"
Click 705 282; Start-Sleep -Seconds 6; Shot "m4-element-studio"
Click 1000 132; Start-Sleep -Seconds 1
Click 700 600; Click 1035 29; Start-Sleep -Seconds 2; Click 923 77; Start-Sleep -Seconds 2; Shot "m5-record-chooser"
Click 481 245; Start-Sleep -Seconds 3
Click 700 600; Start-Sleep -Seconds 1; Click 1035 29; Start-Sleep -Seconds 2; Shot "m6-controls-recording"
Click 923 77; Start-Sleep -Seconds 8; Shot "m7-video-studio"
