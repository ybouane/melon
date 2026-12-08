# Pass 2: the VM now runs at 200% scale; scenario coordinates are in 100% pixels, so every move is scaled.
function Move-To($x, $y) { $r = Rect; $k = [Drive.N]::GetDpiForWindow((Handle)) / 96.0; [void][Drive.N]::SetCursorPos($r.Left + [int]($x * $k), $r.Top + [int]($y * $k)); Start-Sleep -Milliseconds 80 }
Clear-Overlays
Start-Sleep -Seconds 8
Click 600 20
Drag 150 420 850 -60; Start-Sleep -Seconds 2; Shot "s01-dragsplit"
