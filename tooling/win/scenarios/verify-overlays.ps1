# Overlay checks: tab-to-search, download arrival, split headers + focus ring, the switcher, permission banner.
Clear-Overlays
Start-Sleep -Seconds 8
Click 120 600; Start-Sleep -Milliseconds 500
Keys "^t"; Start-Sleep -Seconds 1; Keys "duck"; Start-Sleep -Milliseconds 800; Shot "v1-tabhint"
Keys "{TAB}"; Start-Sleep -Milliseconds 600; Shot "v2-chip"
Keys "cats"; Start-Sleep -Milliseconds 600; Shot "v3-chip-typed"
Keys "{ESC}"; Start-Sleep -Milliseconds 300; Keys "{ESC}"; Start-Sleep -Milliseconds 600
Keys "^t"; Start-Sleep -Seconds 1; Keys "proof.ovh.net/files/10Mb.dat{ENTER}"
Start-Sleep -Milliseconds 700; Shot "v4-arrival-fly"
Start-Sleep -Milliseconds 900; Shot "v5-arrival-card"
Start-Sleep -Seconds 4; Shot "v6-arrival-gone"
Keys "^t"; Start-Sleep -Seconds 1; Keys "permission.site{ENTER}"; Start-Sleep -Seconds 5; Shot "v7-permsite"
Drag 120 260 850 -60; Start-Sleep -Seconds 2; Shot "v8-split"
Click 400 400; Start-Sleep -Milliseconds 600; Shot "v9-split-focus"
KeyDown 0x11; KeyDown 0x09; KeyUp 0x09; Start-Sleep -Milliseconds 600; Shot "v10-switcher"
KeyUp 0x11; Start-Sleep -Seconds 1
