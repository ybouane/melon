# Shoots the window as it opens, then runs the steps in melon-port/sw-mode.txt (one line, separated by spaces), shooting
# after each: "x,y" = click, "esc" = Escape, "s" = scroll, "settings" = open Settings, "w" = wait 3 s.
function Wheel($x, $y, $notches) { Move-To $x $y; foreach ($i in 1..$notches) { [Drive.N]::mouse_event(0x0800, 0, 0, -120, [IntPtr]::Zero); Start-Sleep -Milliseconds 40 }; Start-Sleep -Milliseconds 700 }
$line = @(Get-Content "$env:USERPROFILE/melon-port/sw-mode.txt")[0]
Clear-Overlays
Start-Sleep -Seconds 8
Shot "start"
$n = 0
foreach ($s in ($line -split ' ')) {
  if (-not $s) { continue }
  $n++
  if ($s -eq 'esc') { Keys "{ESC}" }
  elseif ($s -eq 's') { Wheel 650 400 4 }
  elseif ($s -eq 'w') { Start-Sleep -Seconds 3 }
  elseif ($s -eq 'settings') { Click 120 600; Start-Sleep -Seconds 1; Keys "^,"; Start-Sleep -Seconds 1 }
  else { $xy = $s -split ','; Click ([int]$xy[0]) ([int]$xy[1]) }
  Start-Sleep -Seconds 2; Shot "step-$n"
}
