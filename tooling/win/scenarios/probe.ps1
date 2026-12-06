Start-Sleep -Seconds 50
Note ("procs: " + ((Get-Process chrome -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id):$($_.MainWindowTitle)" }) -join ","))
Shot "probe"
