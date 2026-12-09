# Little Melon from a link (Shift+Alt click): opens; Esc, the rail buttons and Ctrl+O close or expand it.
Clear-Overlays
Start-Sleep -Seconds 8
Click 600 20; Keys "^t"; Start-Sleep -Seconds 2; Keys "file:///C:/Users/ybouane/links.html{ENTER}"; Start-Sleep -Seconds 4
Shot "l00-page"
KeyDown 0x10; KeyDown 0x12; Click 333 96; KeyUp 0x12; KeyUp 0x10; Start-Sleep -Seconds 3
Shot "l01-peek"
Keys "{ESC}"; Start-Sleep -Seconds 2; Shot "l02-after-esc"
KeyDown 0x10; KeyDown 0x12; Click 333 96; KeyUp 0x12; KeyUp 0x10; Start-Sleep -Seconds 3
Shot "l02b-reopened"; Click 1108 60; Start-Sleep -Seconds 2; Shot "l03-after-close-button"
KeyDown 0x10; KeyDown 0x12; Click 333 96; KeyUp 0x12; KeyUp 0x10; Start-Sleep -Seconds 3
Shot "l03b-reopened"; Keys "^o"; Start-Sleep -Seconds 2; Shot "l04-after-ctrl-o"
