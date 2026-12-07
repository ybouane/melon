# Settings ▸ Connections ▸ Open…: the Connections window at the top and scrolled (macref/sw/conn-w*.png).
function Wheel($x, $y, $notches) { Move-To $x $y; foreach ($i in 1..$notches) { [Drive.N]::mouse_event(0x0800, 0, 0, -120, [IntPtr]::Zero); Start-Sleep -Milliseconds 40 }; Start-Sleep -Milliseconds 700 }
Clear-Overlays
Start-Sleep -Seconds 6
Click 120 600; Start-Sleep -Seconds 1; Keys "^,"; Start-Sleep -Seconds 2
Click 300 423; Start-Sleep -Milliseconds 1500; Shot "pane"
Click 935 185; Start-Sleep -Seconds 3; Shot "cw-0"
foreach ($k in 1..3) { Wheel 600 400 4; Shot "cw-$k" }
