# The start page with recent sites, in a tab of its own, for the side-by-side with macOS. Needs a profile with some
# history (compare6.ps1 leaves example.net and a download).
Clear-Overlays
Start-Sleep -Seconds 6
Click 120 500; Start-Sleep -Milliseconds 500
Click 80 170; Start-Sleep -Seconds 2; Shot "i0-start-tiles"
# Closing both tabs leaves the Space empty: no toolbar, as on macOS.
Keys "^w"; Start-Sleep -Seconds 1; Click 600 400; Keys "^w"; Start-Sleep -Seconds 2; Shot "i1-empty"
Keys "^t"; Start-Sleep -Seconds 1; Keys "melon://start{ENTER}"; Start-Sleep -Seconds 2; Shot "i2-start-from-bar"
