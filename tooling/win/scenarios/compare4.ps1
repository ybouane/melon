# Split view and a folder, for the side-by-side with macOS. Needs a profile past the guide with
# a page open. The sidebar menu opens at the click: New Folder is 54 px below it, New Split View 82 px.
Clear-Overlays
Start-Sleep -Seconds 6
Click 60 128; Start-Sleep -Seconds 1; Keys "example.net{ENTER}"; Start-Sleep -Seconds 4
RightClick 120 500; Start-Sleep -Seconds 1; Click 160 582; Start-Sleep -Seconds 3; Shot "f1-split"
RightClick 120 500; Start-Sleep -Seconds 1; Click 160 554; Start-Sleep -Seconds 2; Shot "f2-folder"
Keys "{ENTER}"; Start-Sleep -Seconds 1; Shot "f3-folder-named"
