Start-Process powershell -WindowStyle Hidden -ArgumentList "-NoProfile","-File","C:/Users/ybouane/serve.ps1"
Clear-Overlays
Start-Sleep -Seconds 8
Click 459 543; Start-Sleep -Seconds 1
Click 600 20; Keys "^t"; Start-Sleep -Seconds 2; Keys "http://127.0.0.1:8099/notify.html{ENTER}"; Start-Sleep -Seconds 3
Click 387 88; Start-Sleep -Seconds 2; Shot "t01-ask"
Click 978 172; Start-Sleep -Seconds 4; Shot "t02-toast"
