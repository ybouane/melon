# The tab switcher with many tabs, a start tab and quickly visited pages.
Clear-Overlays
Start-Sleep -Seconds 8
Click 120 600; Start-Sleep -Milliseconds 500
Keys "^t"; Start-Sleep -Seconds 1; Keys "melon://start{ENTER}"; Start-Sleep -Seconds 2
Keys "^t"; Start-Sleep -Seconds 1; Keys "example.com{ENTER}"; Start-Sleep -Seconds 3
Keys "^t"; Start-Sleep -Seconds 1; Keys "www.iana.org{ENTER}"; Start-Sleep -Seconds 4
KeyDown 0x11; KeyDown 0x09; KeyUp 0x09; KeyDown 0x09; KeyUp 0x09; KeyDown 0x09; KeyUp 0x09; Start-Sleep -Milliseconds 900; Shot "s1-switcher"; KeyUp 0x11
