# Keyboard/Little Melon parity: Shift-click peek, Esc closes it, Ctrl+Shift+O menu, Alt-click split, pinned cross-site, divider keys.
Get-Process msedge -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep -Seconds 2
Clear-Overlays
Start-Sleep -Seconds 6
Click 700 400; Keys "^l"; Start-Sleep -Milliseconds 600
Keys "data:text/html,<body style=margin:0><a href=https://example.org/ style=font-size:90px>LINKTEXT</a>{ENTER}"; Start-Sleep -Seconds 3
Shot "k0-page"
# Shift-click the link (More information...) -> Little Melon
KeyDown 0x10; Click 900 200; KeyUp 0x10; Start-Sleep -Seconds 3
Shot "k1-peek"
Keys "^+o"; Start-Sleep -Seconds 1
Shot "k2-space-menu"
Keys "^w"; Start-Sleep -Milliseconds 1200
Shot "k3-menu-closed"
Keys "{ESC}"; Start-Sleep -Seconds 1
Shot "k4-esc-closed"
# Ctrl+Alt-click -> peek
KeyDown 0x11; KeyDown 0x12; Click 900 200; KeyUp 0x12; KeyUp 0x11; Start-Sleep -Seconds 3
Shot "k5a-ctrlalt"
Keys "{ESC}"; Start-Sleep -Seconds 1
# Alt-click -> split
KeyDown 0x12; Click 900 200; KeyUp 0x12; Start-Sleep -Seconds 4
Shot "k5-split"
Start-Sleep -Seconds 3
Shot "k6-after"
Keys "^9"; Start-Sleep -Seconds 2
Shot "k7-last-tab"
