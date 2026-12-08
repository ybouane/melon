Clear-Overlays
Get-Process msedge, explorer -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [void][Drive.N]::ShowWindow($_.MainWindowHandle, 6) }
[void](New-Object -ComObject WScript.Shell).AppActivate($p.Id)
Start-Sleep -Seconds 3
Shot "p"
