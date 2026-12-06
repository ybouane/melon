Clear-Overlays
Start-Sleep -Seconds 8
Click 600 20
# The window is 150% scaled: a point in a screenshot is (x - left, y - top) * 1.5 from the window's corner.
RightClick 150 500; Start-Sleep -Seconds 1; Shot "n01-native-menu"
Click 185 241; Start-Sleep -Seconds 1; Shot "n02-picked"
