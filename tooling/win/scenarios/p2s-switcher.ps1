# Pass 2: the VM now runs at 200% scale; scenario coordinates are in 100% pixels, so every move is scaled.
function Move-To($x, $y) { $r = Rect; $k = [Drive.N]::GetDpiForWindow((Handle)) / 96.0; [void][Drive.N]::SetCursorPos($r.Left + [int]($x * $k), $r.Top + [int]($y * $k)); Start-Sleep -Milliseconds 80 }
Clear-Overlays
Start-Sleep -Seconds 8
Click 600 20
Click 150 330; Click 150 400; Click 150 470
KeyDown 0x11; KeyDown 0x09; KeyUp 0x09; KeyDown 0x09; KeyUp 0x09; Shot "w01-switcher"
KeyUp 0x11; Start-Sleep -Seconds 1; Shot "w02-switched"
