# Settings > Account & Sync against a LOCAL melon-cloud (tunnelled to 127.0.0.1:47123; never the real service): signs in
# with the address in melon-port/sw-email.txt and the code the test writes to melon-port/sw-code.txt, then shoots the pane.
# melon-port/sw-mode.txt line 2 (optional): steps separated by spaces, "x,y" = click then shot, "esc" = Escape, "s" = scroll.
function Wheel($x, $y, $notches) { Move-To $x $y; foreach ($i in 1..$notches) { [Drive.N]::mouse_event(0x0800, 0, 0, -120, [IntPtr]::Zero); Start-Sleep -Milliseconds 40 }; Start-Sleep -Milliseconds 700 }
$dir = "$env:USERPROFILE/melon-port"
$email = (Get-Content "$dir/sw-email.txt").Trim()
$steps = @(Get-Content "$dir/sw-mode.txt")
Clear-Overlays
Start-Sleep -Seconds 6
Click 120 600; Start-Sleep -Seconds 1; Keys "^,"; Start-Sleep -Seconds 2
Click 300 315; Start-Sleep -Seconds 2; Shot "signedout"
Keys $email; Keys "{ENTER}"; Start-Sleep -Seconds 2; Shot "code"
$d = (Get-Date).AddSeconds(40)
while (-not (Test-Path "$dir/sw-code.txt") -and (Get-Date) -lt $d) { Start-Sleep -Milliseconds 500 }
if (Test-Path "$dir/sw-code.txt") { Keys ((Get-Content "$dir/sw-code.txt").Trim()) } else { Note "no code" }
Start-Sleep -Seconds 8; Shot "signedin"
$n = 0
if ($steps.Count -gt 1) {
  foreach ($s in ($steps[1] -split ' ')) {
    $n++
    if ($s -eq 'esc') { Keys "{ESC}" } elseif ($s -eq 's') { Wheel 650 400 4 } else { $xy = $s -split ','; Click ([int]$xy[0]) ([int]$xy[1]) }
    Start-Sleep -Seconds 2; Shot "step-$n"
  }
}
