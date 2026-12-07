# The sidebar and its Space switcher next to macOS: three Spaces (seeded in MELON_HOME), rows, hover, the name bubble,
# a Space switch mid-slide, and the sidebar after it.
Clear-Overlays
Start-Sleep -Seconds 6
Click 700 400; Start-Sleep -Milliseconds 500
Keys "^t"; Start-Sleep -Seconds 1; Keys "example.com{ENTER}"; Start-Sleep -Seconds 4
Keys "^t"; Start-Sleep -Seconds 1; Keys "example.org{ENTER}"; Start-Sleep -Seconds 4
Shot "s1-sidebar"
Move-To 120 200; Start-Sleep -Milliseconds 400; Shot "s2-row-hover"
Move-To 172 740; Start-Sleep -Milliseconds 1200; Shot "s3-switcher-hover"
Move-To 120 740; Start-Sleep -Milliseconds 1200; Shot "s4-tile-work"
Click 120 740; Start-Sleep -Milliseconds 120; Shot "s5-switch-mid"
Start-Sleep -Seconds 1; Move-To 700 400; Start-Sleep -Milliseconds 800; Shot "s6-switched"
