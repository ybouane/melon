# DevTools in every dock position (coordinates are window-relative px at 100 %; drive.ps1 scales them to the display).
# The front-end's three-dots menu holds the dock-side icons (undock, left, bottom, right); the profile remembers the last dock.
# Run order used in the audit: right (default) -> left (1100,95 from the menu at 1148,61) -> bottom (729,95) -> undock (below).
Clear-Overlays
Start-Sleep -Seconds 8
Click 600 350; Keys "{F12}"; Start-Sleep -Seconds 6; Shot "c01-start"
Click 1148 467; Start-Sleep -Seconds 1
Click 1073 500; Start-Sleep -Seconds 5; Shot "c02-undocked"
