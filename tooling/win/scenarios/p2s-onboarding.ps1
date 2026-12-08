# Pass 2: the VM now runs at 200% scale; scenario coordinates are in 100% pixels, so every move is scaled.
function Move-To($x, $y) { $r = Rect; $k = [Drive.N]::GetDpiForWindow((Handle)) / 96.0; [void][Drive.N]::SetCursorPos($r.Left + [int]($x * $k), $r.Top + [int]($y * $k)); Start-Sleep -Milliseconds 80 }
Clear-Overlays
Start-Sleep -Seconds 8
Shot "o01-welcome"
Click 565 547; Click 565 547; Click 565 547; Start-Sleep -Seconds 1; Shot "o02-ctrlt"
Click 565 547; Start-Sleep -Seconds 1; Shot "o03-last"
Click 565 547; Start-Sleep -Seconds 2; Shot "o04-done"
