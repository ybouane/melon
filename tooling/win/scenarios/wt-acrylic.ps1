# Windows Terminal's own acrylic, as the reference for what this machine can render: acrylic profile at 30% opacity over the wallpaper.
$dir = "$env:LOCALAPPDATA\Packages\Microsoft.WindowsTerminal_8wekyb3d8bbwe\LocalState"
New-Item -ItemType Directory -Force $dir | Out-Null
$file = "$dir\settings.json"
if ((Test-Path $file) -and -not (Test-Path "$file.melon-bak")) { Copy-Item $file "$file.melon-bak" }
'{ "profiles": { "defaults": { "useAcrylic": true, "opacity": 30, "colorScheme": "One Half Dark" }, "list": [ { "guid": "{61c54bbd-c2c6-5271-96e7-009a87ff44bf}", "name": "Windows PowerShell", "commandline": "powershell.exe" } ] }, "defaultProfile": "{61c54bbd-c2c6-5271-96e7-009a87ff44bf}", "launchMode": "default", "initialPos": "200,200", "initialCols": 90, "initialRows": 28 }' | Set-Content -Encoding utf8 $file
Start-Process wt.exe
Start-Sleep 6
Shot "wt-acrylic"
Get-Process WindowsTerminal -ErrorAction SilentlyContinue | Stop-Process -Force
if (Test-Path "$file.melon-bak") { Move-Item -Force "$file.melon-bak" $file }
