Start-Process powershell -WindowStyle Hidden -ArgumentList "-NoProfile","-File","C:/Users/ybouane/serve.ps1"
Clear-Overlays
Start-Sleep -Seconds 8
Click 600 20; Keys "^t"; Start-Sleep -Seconds 2; Keys "http://127.0.0.1:8099/login.html{ENTER}"; Start-Sleep -Seconds 4
Click 500 145; Start-Sleep -Seconds 1; Keys "alice"; Keys "{TAB}"; Keys "s3cret"; Shot "w00-typed"; Keys "{ENTER}"; Start-Sleep -Seconds 3; Shot "w01-submitted"; Start-Sleep -Seconds 1; Shot "w02-after"
Note ("running after submit: " + (-not $p.HasExited))
