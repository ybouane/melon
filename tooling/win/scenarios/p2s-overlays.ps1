# Pass 2: the VM now runs at 200% scale; scenario coordinates are in 100% pixels, so every move is scaled.
function Move-To($x, $y) { $r = Rect; $k = [Drive.N]::GetDpiForWindow((Handle)) / 96.0; [void][Drive.N]::SetCursorPos($r.Left + [int]($x * $k), $r.Top + [int]($y * $k)); Start-Sleep -Milliseconds 80 }
# The toolbar and every floating surface, for the side-by-side with macOS: the address (hovered), page controls, find,
# the command bar (empty and typed), and the downloads panel while a download runs. Any profile past the guide.
Clear-Overlays
Start-Sleep -Seconds 6
Click 120 600; Start-Sleep -Milliseconds 500
Keys "^t"; Start-Sleep -Seconds 1; Keys "example.com{ENTER}"; Start-Sleep -Seconds 5; Shot "o0-page"
Move-To 600 24; Start-Sleep -Seconds 1; Shot "o1-address-hover"
Click 1031 24; Start-Sleep -Seconds 2; Shot "o2-controls"
Keys "{ESC}"; Start-Sleep -Milliseconds 600
Click 700 400; Keys "^f"; Start-Sleep -Seconds 1; Keys "domain"; Start-Sleep -Seconds 1; Shot "o3-find"
Keys "{ESC}"; Start-Sleep -Milliseconds 600
Keys "^t"; Start-Sleep -Seconds 1; Shot "o4-bar"
Keys "exam"; Start-Sleep -Seconds 1; Shot "o5-bar-typed"
Keys "{ESC}"; Start-Sleep -Milliseconds 600
Keys "^t"; Start-Sleep -Seconds 1; Keys "proof.ovh.net/files/100Mb.dat{ENTER}"; Start-Sleep -Seconds 5; Shot "o6-downloading"
Click 971 24; Start-Sleep -Seconds 2; Shot "o7-downloads"
Keys "{ESC}"; Start-Sleep -Milliseconds 600
