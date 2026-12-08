# The overlay scrollbar: a thin pill that shows while the page scrolls, and widens when the pointer is on it.
Clear-Overlays
Start-Sleep -Seconds 7
Wheel 1200 500 3; Shot "sb1-scrolling"
Start-Sleep -Seconds 3; Shot "sb2-idle"
Wheel 1200 500 2; Move-To 2310 500; Start-Sleep -Milliseconds 500; Shot "sb3-hover"
