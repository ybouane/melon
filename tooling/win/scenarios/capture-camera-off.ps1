# Turns "Include camera" off in the shared test profile (the switch is remembered).
Clear-Overlays
Start-Sleep -Seconds 4
function Switch-Blue { $r = Rect; $bmp = New-Object System.Drawing.Bitmap 1, 1; $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($r.Left + 541, $r.Top + 315, 0, 0, (New-Object System.Drawing.Size 1, 1)); $c = $bmp.GetPixel(0, 0); $c.B -gt 200 -and $c.R -lt 80 }
Click 700 400
Click 1035 29; Start-Sleep -Seconds 2
Click 923 77; Start-Sleep -Seconds 2
if (Switch-Blue) { Click 480 315 }
Start-Sleep -Seconds 2; Shot "off"; Keys "{ESC}"
