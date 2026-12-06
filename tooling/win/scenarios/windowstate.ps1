Clear-Overlays
Start-Sleep -Seconds 8
Drag 600 20 100 60; Start-Sleep -Seconds 1; State "moved"
$r = Rect; Click (($r.Right - $r.Left) - 27) 24; Start-Sleep -Seconds 12
Note ("saved: " + (Get-Content C:/Users/ybouane/melon-shell-profile/melon-window.json -Raw))
