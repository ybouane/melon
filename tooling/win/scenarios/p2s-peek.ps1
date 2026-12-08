# Pass 2: the VM now runs at 200% scale; scenario coordinates are in 100% pixels, so every move is scaled.
function Move-To($x, $y) { $r = Rect; $k = [Drive.N]::GetDpiForWindow((Handle)) / 96.0; [void][Drive.N]::SetCursorPos($r.Left + [int]($x * $k), $r.Top + [int]($y * $k)); Start-Sleep -Milliseconds 80 }
# Little Melon from --melon-test-littlearc (5 s after start), Esc closes it; then a hovered link's pill.
Clear-Overlays
Start-Sleep -Seconds 9
Shot "p0-little-melon"
Keys "{ESC}"; Start-Sleep -Seconds 1
Click 700 400; Keys "^l"; Start-Sleep -Milliseconds 600
Keys "data:text/html,<a href='https://example.org/a-long-path' style='font-size:90px'>LINK</a>{ENTER}"; Start-Sleep -Seconds 3
Move-To 700 400; Start-Sleep -Milliseconds 400; Move-To 330 110; Start-Sleep -Seconds 1
Shot "p2-hover"
