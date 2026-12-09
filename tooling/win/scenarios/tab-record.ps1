# A tab recording follows the tab: the window is moved and another tab is shown while it records; the video must keep
# showing the first tab, where it is. (The file is in Videos; check its frames at the start, after the move and after the switch.)
Clear-Overlays
Start-Sleep -Seconds 6
Click 600 20; Keys "^t"; Start-Sleep -Seconds 2; Keys "file:///C:/Users/ybouane/links.html{ENTER}"; Start-Sleep -Seconds 4
Click 700 600; Click 1069 24; Start-Sleep -Seconds 2; Click 961 80; Start-Sleep -Seconds 2
Click 481 245; Start-Sleep -Seconds 4; Shot "r2-recording"
Drag 100 8 150 100; Start-Sleep -Seconds 4; Shot "r3-moved"
Click 700 500; Keys "^t"; Start-Sleep -Seconds 2; Keys "https://example.com{ENTER}"; Start-Sleep -Seconds 6; Shot "r4-other-tab"
[void][Drive.N]::SetCursorPos(1487, 76); Start-Sleep -Milliseconds 300; [Drive.N]::mouse_event(2, 0, 0, 0, 0); Start-Sleep -Milliseconds 60; [Drive.N]::mouse_event(4, 0, 0, 0, 0); Start-Sleep -Seconds 8; Shot "r5-stopped"
