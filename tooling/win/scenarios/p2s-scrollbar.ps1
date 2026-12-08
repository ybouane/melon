# Pass 2: the VM now runs at 200% scale; scenario coordinates are in 100% pixels, so every move is scaled.
function Move-To($x, $y) { $r = Rect; $k = [Drive.N]::GetDpiForWindow((Handle)) / 96.0; [void][Drive.N]::SetCursorPos($r.Left + [int]($x * $k), $r.Top + [int]($y * $k)); Start-Sleep -Milliseconds 80 }
Clear-Overlays
Start-Sleep -Seconds 7
Click 700 400
Wheel 1200 500 3; Shot "sb1"
Start-Sleep -Seconds 3; Shot "sb2-idle"
