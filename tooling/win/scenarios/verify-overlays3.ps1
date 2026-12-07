# Arrival card (with the page keeping the keyboard), password card placement.
Clear-Overlays
Start-Sleep -Seconds 8
Click 120 600; Start-Sleep -Milliseconds 500
Keys "^t"; Start-Sleep -Seconds 1; Keys "proof.ovh.net/files/100Mb.dat{ENTER}"
Start-Sleep -Milliseconds 350; Shot "y1-arrival-fly"
Start-Sleep -Milliseconds 900; Shot "y2-arrival-card"
Start-Sleep -Seconds 4
Keys "^t"; Start-Sleep -Seconds 1; Keys "127.0.0.1:8099/login.html{ENTER}"; Start-Sleep -Seconds 3
Click 340 112; Start-Sleep -Milliseconds 500
foreach ($c in "a","l","i","c","e") { Keys $c; Start-Sleep -Milliseconds 120 }
Click 340 152; Start-Sleep -Milliseconds 500
foreach ($c in "s","3","c","r","e","t") { Keys $c; Start-Sleep -Milliseconds 120 }
Shot "y3-typed"
Click 300 199; Start-Sleep -Seconds 3; Shot "y4-password"
