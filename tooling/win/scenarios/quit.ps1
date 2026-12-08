# Closing the window must end the program.
Clear-Overlays
Click 600 20; State "start"
$r = Rect; Click (($r.Right - $r.Left) / (Zoom) - 27) 24
foreach ($i in 1..6) {
  Start-Sleep 5; $p.Refresh()
  Note "after $($i*5)s: exited=$($p.HasExited) chrome=$(@(Get-Process chrome -ErrorAction SilentlyContinue).Count)"
  if ($p.HasExited) { break }
}
Shot "after"
