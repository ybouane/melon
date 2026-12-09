# Little Melon keys on the keyboard: Ctrl+W closes it; Ctrl+O keeps it as a tab (and must not also open the Open File dialog).
Clear-Overlays
Start-Sleep -Seconds 8
Click 600 20; Keys "^t"; Start-Sleep -Seconds 2; Keys "file:///C:/Users/ybouane/links.html{ENTER}"; Start-Sleep -Seconds 4
KeyDown 0x10; KeyDown 0x12; Click 333 96; KeyUp 0x12; KeyUp 0x10; Start-Sleep -Seconds 3
Keys "^w"; Start-Sleep -Seconds 2; Shot "k01-after-ctrl-w"
KeyDown 0x10; KeyDown 0x12; Click 333 96; KeyUp 0x12; KeyUp 0x10; Start-Sleep -Seconds 3
Keys "^o"; Start-Sleep -Seconds 3; Shot "k02-after-ctrl-o"
Click 219 25; Start-Sleep -Seconds 2; Shot "k03-after-click-toggle"
