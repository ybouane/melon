# Pass 2: the Space editor, every section, scrolled, plus hover on its controls.
Clear-Overlays
Start-Sleep -Seconds 8
Click 600 20
Keys "^%n"; Start-Sleep -Seconds 2; Shot "e0"
function Wheel2($n) { Move-To 1000 500; foreach ($i in 1..$n) { [Drive.N]::mouse_event(0x800, 0, 0, -120, 0); Start-Sleep -Milliseconds 60 }; Start-Sleep -Milliseconds 700 }
foreach ($k in 1..5) { Wheel2 4; Shot "e$k" }
