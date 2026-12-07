Clear-Overlays
Start-Sleep -Seconds 8
Click 600 20; Keys "^t"; Start-Sleep -Seconds 2; Keys "file:///C:/Users/ybouane/melon-port/leave.html{ENTER}"; Start-Sleep -Seconds 3
Click 700 400; Start-Sleep -Milliseconds 500; Keys "^w"; Start-Sleep -Seconds 2; Shot "l0-dialog"
Keys "{ESC}"; Start-Sleep -Seconds 2; Shot "l1-stayed"
Keys "^t"; Start-Sleep -Seconds 2; Keys "https://en.wikipedia.org/wiki/Melon{ENTER}"; Start-Sleep -Seconds 6
Click 700 400; Keys "^%r"; Start-Sleep -Seconds 2; Shot "r0-reader"
Keys "^t"; Start-Sleep -Seconds 2; Keys "file:///C:/Users/ybouane/probe.html{ENTER}"; Start-Sleep -Seconds 4
Click 463 226; Start-Sleep -Seconds 3
Click 222 736; Start-Sleep -Seconds 1; Shot "d0-panel"
