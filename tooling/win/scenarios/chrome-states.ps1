# The top-left chrome in each sidebar state: docked, hidden (floating off), floating revealed; then maximized.
Clear-Overlays
Start-Sleep -Seconds 6
Shot "a-docked"
Click 219 25; Start-Sleep -Milliseconds 1200; Shot "b-hidden"
Move-To 300 400; Start-Sleep -Milliseconds 300; Move-To 4 400; Start-Sleep -Milliseconds 80; Shot "c-float-mid"; Start-Sleep -Milliseconds 700; Shot "c-float"
Move-To 700 400; Start-Sleep -Milliseconds 800; Shot "d-float-gone"
