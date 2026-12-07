Clear-Overlays
Start-Sleep -Seconds 4
Click 600 20; Keys "^t"; Start-Sleep -Seconds 2; Keys "https://example.com{ENTER}"; Start-Sleep -Seconds 4
Click 188 24; Start-Sleep -Seconds 1; Keys "f"; Keys "i"; Keys "i"; Keys "{ENTER}"; Start-Sleep -Seconds 4
Click 886 162; Start-Sleep -Seconds 6
$s = (New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Desktop') + '\Example Domain.lnk'); Note ("ARGS " + $s.Arguments)
