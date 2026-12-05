# melon_shell_poc: input, focus, command bar, split divider, window drag/resize/maximize.
Clear-Overlays
State "start"
Shot "01-start"
# Click into page 1's field (activates the window) and type.
Click 340 195; State "after click"; Keys "hello page one"; Shot "02-page-typing"
Click 100 67; Keys "sidebar text"; Shot "03-sidebar-typing"
Click 340 400; Keys "^k"; Start-Sleep -Milliseconds 600; Keys "command bar text"; Shot "04-commandbar"
Keys "{ESC}"; Shot "05-commandbar-closed"
# The divider between the two pages.
$r = Rect; $w = $r.Right - $r.Left; $h = $r.Bottom - $r.Top
$divider = 240 + [int](($w - 240 - 16) / 2) + 4
Drag $divider 400 180 0; Shot "06-divider"; State "after divider"
Drag 700 20 -60 50; State "after title drag"; Shot "07-window-moved"
$r = Rect; Drag (($r.Right - $r.Left) - 2) (($r.Bottom - $r.Top) - 2) -200 -120; State "after resize"; Shot "08-resized"
DoubleClick 500 20; State "after title double click"; Shot "09-maximized"
DoubleClick 500 20; State "after second double click"; Shot "10-restored"
function Size { $r = Rect; @(($r.Right - $r.Left), ($r.Bottom - $r.Top)) }
$w, $h = Size; Drag ($w - 2) 300 -80 0; State "after right edge resize"
$w, $h = Size; Drag 500 ($h - 2) 0 -60; State "after bottom edge resize"
$w, $h = Size; Drag 2 300 60 0; State "after left edge resize"; Shot "11-edges"
$w, $h = Size; Click ($w - 69) 20; Start-Sleep -Milliseconds 600; State "after maximize button"; Shot "12-max-button"
$w, $h = Size; Click ($w - 69) 20; Start-Sleep -Milliseconds 600; State "after restore button"
$w, $h = Size; Click ($w - 115) 20; State "after minimize button"
[void][Drive.N]::ShowWindow((Handle), 9); Start-Sleep -Milliseconds 800; State "after restore from taskbar"; Shot "13-back"
# Frames of the command bar's entrance.
Click 340 400
[System.Windows.Forms.SendKeys]::SendWait("^k"); Shot "14-anim-a"; Shot "15-anim-b"; Start-Sleep -Milliseconds 600; Shot "16-anim-end"
Keys "{ESC}"
$w, $h = Size; Click ($w - 23) 20; Start-Sleep -Seconds 1; Note "after close button: exited=$($p.HasExited)"
