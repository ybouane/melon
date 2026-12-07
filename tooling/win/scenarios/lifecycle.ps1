# Quit with a page that asks before leaving (beforeunload), Stay; then a page that hangs (Page Unresponsive).
Clear-Overlays
Start-Sleep -Seconds 6
Click 700 400; Start-Sleep -Milliseconds 500
Keys "^t"; Start-Sleep -Seconds 1
Keys "data:text/html,<body onbeforeunload='return 1'><input autofocus style=font-size:40px value=typed></body>{ENTER}"; Start-Sleep -Seconds 3
Click 500 200; Keys "x"; Start-Sleep -Milliseconds 500
Keys "^+q"; Start-Sleep -Seconds 3; Shot "l0-quit-asks"
Keys "{ESC}"; Start-Sleep -Seconds 2; Shot "l1-stayed"
Keys "^t"; Start-Sleep -Seconds 1
Keys "data:text/html,<button onclick='while{(}1{)}{{}{}}' style=font-size:60px>HANG</button>{ENTER}"; Start-Sleep -Seconds 3
Click 320 110; Start-Sleep -Seconds 2; Click 600 400; Keys "a"
Start-Sleep -Seconds 20; Shot "l2-unresponsive"
