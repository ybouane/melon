# The downloads popover, for the side-by-side with macOS. Run on a profile just past the guide (one New Tab open):
# the toolbar's downloads button shows once a download starts.
Clear-Overlays
Start-Sleep -Seconds 6
Shot "h-1-before"; Click 120 500; Start-Sleep -Milliseconds 500
Keys "^t"; Start-Sleep -Seconds 1; Keys "proof.ovh.net/files/100Mb.dat{ENTER}"; Start-Sleep -Seconds 5; Shot "h0-download"
Click 967 28; Start-Sleep -Seconds 2; Shot "h1-downloads"
Start-Sleep -Seconds 3; Shot "h2-downloads-later"
