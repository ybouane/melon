# Launched with --melon-open https://example.com/: the tab opens (flag values keep their flag). Pin it, then menus.
Clear-Overlays
Start-Sleep -Seconds 8
Shot "b0-opened"
Click 700 400; Keys "^d"; Start-Sleep -Seconds 2; Shot "b1-pinned"
RightClick 100 178; Start-Sleep -Seconds 1; Shot "b2-tab-menu"
Keys "{ESC}"; Start-Sleep -Milliseconds 500
Click 1035 28; Start-Sleep -Seconds 1; Shot "b3-controls"
Keys "{ESC}"; Start-Sleep -Milliseconds 500
Click 700 400; Keys "^o"; Start-Sleep -Seconds 3; Shot "b4-open-file"
Keys "{ESC}"; Start-Sleep -Seconds 1
