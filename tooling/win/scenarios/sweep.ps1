# Colour/metrics sweep against macOS: the start page, the tab switcher, the downloads panel, a peek, and a split.
Clear-Overlays
Start-Sleep -Seconds 8
Click 120 600; Start-Sleep -Milliseconds 500
Keys "^t"; Start-Sleep -Seconds 1; Keys "melon://start{ENTER}"; Start-Sleep -Seconds 2; Shot "q0-start"
Keys "^t"; Start-Sleep -Seconds 1; Keys "example.com{ENTER}"; Start-Sleep -Seconds 4
Keys "^t"; Start-Sleep -Seconds 1; Keys "example.net{ENTER}"; Start-Sleep -Seconds 4
Keys "^t"; Start-Sleep -Seconds 1; Keys "www.iana.org{ENTER}"; Start-Sleep -Seconds 6
KeyDown 0x11; KeyDown 0x09; KeyUp 0x09; Start-Sleep -Milliseconds 900; Shot "q1-switcher"
KeyUp 0x11; Start-Sleep -Seconds 1
Keys "^t"; Start-Sleep -Seconds 1; Keys "example.com{ENTER}"; Start-Sleep -Seconds 4
Keys "^t"; Start-Sleep -Seconds 1; Keys "proof.ovh.net/files/100Mb.dat{ENTER}"; Start-Sleep -Seconds 5
Click 971 24; Start-Sleep -Seconds 2; Shot "q2-downloads"
Keys "{ESC}"; Start-Sleep -Milliseconds 600
Keys "^t"; Start-Sleep -Seconds 1; Keys "http://127.0.0.1:8099/links.html{ENTER}"; Start-Sleep -Seconds 3
KeyDown 0x10; Click 330 100; KeyUp 0x10; Start-Sleep -Seconds 3; Shot "q3-peek"
Keys "{ESC}"; Start-Sleep -Seconds 1
Click 1004 29; Start-Sleep -Milliseconds 800; Keys "{DOWN}"; Keys "{DOWN}"; Keys "{ENTER}"; Start-Sleep -Seconds 3; Shot "q4-split"
