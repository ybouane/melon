# New Window, New Private Window, and a second start of the program with an address (a link from another app).
Clear-Overlays
Start-Sleep -Seconds 6
Click 700 400; Start-Sleep -Milliseconds 500
Shot "w0-first"
Keys "^n"; Start-Sleep -Seconds 4; Shot "w1-new-window"
Keys "{ESC}"; Start-Sleep -Milliseconds 500
Keys "^+n"; Start-Sleep -Seconds 4; Shot "w2-private"
Keys "{ESC}"; Start-Sleep -Seconds 1; Shot "w3-private-start"
$exe = (Get-Process -Id $p.Id).Path
Start-Process $exe -ArgumentList '--user-data-dir=C:/Users/ybouane/melon-port/fresh1', 'https://example.com/'
Start-Sleep -Seconds 5; Shot "w4-second-start"
