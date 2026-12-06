Clear-Overlays
Start-Sleep -Seconds 8
Click 600 20
Click 150 330; Click 150 400; Click 150 470
KeyDown 0x11; KeyDown 0x09; KeyUp 0x09; KeyDown 0x09; KeyUp 0x09; Shot "w01-switcher"
KeyUp 0x11; Start-Sleep -Seconds 1; Shot "w02-switched"
