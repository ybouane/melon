# A Glass Space: the window's backdrop, tint and caption area; then the taskbar button still minimizes it.
Clear-Overlays
Start-Sleep -Seconds 8
Shot "l0-glass"
$style = [Drive.N]::GetWindowLong((Handle), -16)
Note ("style=0x{0:X}" -f $style)
# The taskbar button (the last one, Melon's) minimizes and restores it.
[void][Drive.N]::SetCursorPos(975, 920); [Drive.N]::mouse_event(2, 0, 0, 0, 0); [Drive.N]::mouse_event(4, 0, 0, 0, 0); Start-Sleep -Seconds 1
Note ("minimized=" + [Drive.N]::IsIconic((Handle)))
[Drive.N]::mouse_event(2, 0, 0, 0, 0); [Drive.N]::mouse_event(4, 0, 0, 0, 0); Start-Sleep -Seconds 1
Note ("restored=" + -not [Drive.N]::IsIconic((Handle)))
