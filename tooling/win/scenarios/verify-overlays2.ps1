# Overlay checks 2: download arrival, permission banner, password card, Split View menu + pane headers + focus ring.
Clear-Overlays
Start-Sleep -Seconds 8
Click 120 600; Start-Sleep -Milliseconds 500
Keys "^t"; Start-Sleep -Seconds 1; Keys "proof.ovh.net/files/100Mb.dat{ENTER}"
Start-Sleep -Milliseconds 350; Shot "x1-arrival-fly"
Start-Sleep -Milliseconds 900; Shot "x2-arrival-card"
Start-Sleep -Seconds 4; Shot "x3-arrival-gone"
Keys "^t"; Start-Sleep -Seconds 1; Keys "permission.site{ENTER}"; Start-Sleep -Seconds 5
Click 920 228; Start-Sleep -Seconds 2; Shot "x4-permission"
Keys "{ESC}"; Start-Sleep -Milliseconds 600
Keys "^t"; Start-Sleep -Seconds 1; Keys "127.0.0.1:8099/login.html{ENTER}"; Start-Sleep -Seconds 3
Click 340 112; Start-Sleep -Milliseconds 500; Keys "alice"; Keys "{TAB}"; Keys "s3cret"; Keys "{ENTER}"; Start-Sleep -Seconds 3; Shot "x5-password"
Keys "{ESC}"; Start-Sleep -Milliseconds 600
Click 1004 29; Start-Sleep -Milliseconds 800; Shot "x6-splitmenu"
Keys "{DOWN}"; Keys "{DOWN}"; Keys "{ENTER}"; Start-Sleep -Seconds 2; Shot "x7-split"
Click 400 400; Start-Sleep -Milliseconds 800; Shot "x8-split-focus"
