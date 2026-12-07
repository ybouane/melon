# Stop from the page controls while a tab records (Batch 15). The recording HUD is a top-level window of the program,
# so the window's handle is kept from before it shows.
Clear-Overlays
Start-Sleep -Seconds 4
Click 600 20; Keys "^t"; Keys "https://example.com{ENTER}"; Start-Sleep -Seconds 4
$main = Handle
function Handle { $main }
Click 1035 29; Start-Sleep -Seconds 2; Click 923 77; Start-Sleep -Seconds 2; Shot "t1-record-chooser"
Click 481 245; Start-Sleep -Seconds 4; Shot "t2-recording"
Click 700 600; Start-Sleep -Seconds 1; Click 1035 29; Start-Sleep -Seconds 2; Shot "t3-controls-recording"
Click 923 77; Start-Sleep -Seconds 8; Shot "t4-video-studio"
