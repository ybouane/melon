# Batch 5 checks: the tab and Space menus (for archiving), a start tab in the switcher, the download row menu and a
# download dragged out to the desktop.
Clear-Overlays
Start-Sleep -Seconds 8
Click 120 600; Start-Sleep -Milliseconds 500
RightClick 120 219; Start-Sleep -Milliseconds 800; Shot "a0-tabmenu"; Keys "{ESC}"; Start-Sleep -Milliseconds 500
RightClick 124 727; Start-Sleep -Milliseconds 800; Shot "a1-spacemenu"; Keys "{ESC}"; Start-Sleep -Milliseconds 500
Keys "^t"; Start-Sleep -Seconds 1; Keys "melon://start{ENTER}"; Start-Sleep -Seconds 2
Keys "^t"; Start-Sleep -Seconds 1; Keys "example.com{ENTER}"; Start-Sleep -Seconds 4
KeyDown 0x11; KeyDown 0x09; KeyUp 0x09; Start-Sleep -Milliseconds 900; Shot "a2-switcher"; KeyUp 0x11; Start-Sleep -Seconds 1
Keys "^t"; Start-Sleep -Seconds 1; Keys "example.com{ENTER}"; Start-Sleep -Seconds 4
Keys "^t"; Start-Sleep -Seconds 1; Keys "proof.ovh.net/files/1Mb.dat{ENTER}"; Start-Sleep -Seconds 6
Click 971 24; Start-Sleep -Seconds 2; Shot "a3-downloads"
RightClick 940 140; Start-Sleep -Milliseconds 900; Shot "a4-dlmenu"; Keys "{ESC}"; Start-Sleep -Milliseconds 500
Click 971 24; Start-Sleep -Seconds 2
Drag 940 140 -1000 120; Start-Sleep -Seconds 3; Shot "a5-dragged"
