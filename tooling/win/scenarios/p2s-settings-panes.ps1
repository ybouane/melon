# Pass 2: the VM now runs at 200% scale; scenario coordinates are in 100% pixels, so every move is scaled.
function Move-To($x, $y) { $r = Rect; $k = [Drive.N]::GetDpiForWindow((Handle)) / 96.0; [void][Drive.N]::SetCursorPos($r.Left + [int]($x * $k), $r.Top + [int]($y * $k)); Start-Sleep -Milliseconds 80 }
# Every Settings pane at the top and scrolled, for the side-by-side with macOS (macref/sw/<pane>-<n>.png).
# The dialog is 820x600 centred in the 1200x760 window: nav x 300, content x 600.
function Wheel($x, $y, $notches) { Move-To $x $y; foreach ($i in 1..$notches) { [Drive.N]::mouse_event(0x0800, 0, 0, -120, [IntPtr]::Zero); Start-Sleep -Milliseconds 40 }; Start-Sleep -Milliseconds 700 }
Clear-Overlays
Start-Sleep -Seconds 6
Click 120 600; Start-Sleep -Seconds 1; Keys "^,"; Start-Sleep -Seconds 2; Shot "open"
$panes = @(@("general",161),@("appearance",197),@("spaces",233),@("shortcuts",269),@("account",315),@("privacy",351),@("importing",387),@("connections",423),@("remoteAccess",459),@("agents",495),@("about",541),@("advanced",577))
foreach ($pn in $panes) {
  Click 300 $pn[1]; Start-Sleep -Milliseconds 1500; Shot "$($pn[0])-0"
  foreach ($k in 1..3) { Wheel 650 400 4; Shot "$($pn[0])-$k" }
}
