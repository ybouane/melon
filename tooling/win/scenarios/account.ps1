# Settings ▸ Account & Sync: sign in with the emailed code. The email is typed, then the scenario waits (90 s) for
# `code.txt` in the run folder (put there by the person or script reading the mailed code).
Start-Sleep 8
Click 535 548; Start-Sleep 2
Click 186 736; Start-Sleep 2
Click 338 212; Start-Sleep 3
Keys 'test@example.com'; Keys '{ENTER}'; Start-Sleep 4; Shot 'account-1'
$t = 0; while (-not (Test-Path "$run/code.txt") -and $t -lt 90) { Start-Sleep 2; $t += 2 }
if (Test-Path "$run/code.txt") { Keys ((Get-Content "$run/code.txt" -Raw).Trim()); Keys '{ENTER}'; Start-Sleep 8; Shot 'account-2'; Start-Sleep 20; Shot 'account-3' }
