# DevTools docked, the front-end's own dock menu, and the maximized (opaque) / restored (glass) window. Coordinates are
# window-relative physical pixels of the 200 % display (the window is 2400 x 1520).
Clear-Overlays
Start-Sleep -Seconds 8
Click 1200 700; Keys "{F12}"; Start-Sleep -Seconds 6; Shot "k01-docked"
Click 2290 123; Start-Sleep -Seconds 1; Shot "k02-menu"
Keys "{ESC}"; Start-Sleep -Seconds 1
Click 2260 48; Start-Sleep -Seconds 3; Shot "k03-maximized"
Click 2715 46; Start-Sleep -Seconds 3; Shot "k04-restored"
