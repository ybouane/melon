# The capture flow (Batch 15): the screenshot chooser, region select mid-drag, the studio, the record chooser, the HUD.
Clear-Overlays
Start-Sleep -Seconds 4
Click 600 20; Keys "^t"; Keys "https://example.com{ENTER}"; Start-Sleep -Seconds 4
Shot "s0-page"
Click 700 450; Keys "^+s"; Start-Sleep -Seconds 2; Shot "s1-chooser"
Keys "{ESC}"; Start-Sleep -Seconds 1; Shot "s1b-closed"
Keys "^+s"; Start-Sleep -Seconds 2
Click 707 261; Start-Sleep -Seconds 2; Shot "s2-region-hint"
$r = Rect; [void][Drive.N]::SetCursorPos($r.Left + 420, $r.Top + 250); Start-Sleep -Milliseconds 150
[Drive.N]::mouse_event(2, 0, 0, 0, 0); Start-Sleep -Milliseconds 120
foreach ($i in 1..10) { [void][Drive.N]::SetCursorPos($r.Left + 420 + 26 * $i, $r.Top + 250 + 20 * $i); [Drive.N]::mouse_event(1, 0, 0, 0, 0); Start-Sleep -Milliseconds 40 }
Start-Sleep -Milliseconds 400; Shot "s3-region-drag"
[Drive.N]::mouse_event(4, 0, 0, 0, 0); Start-Sleep -Seconds 6
Shot "s4-studio"
