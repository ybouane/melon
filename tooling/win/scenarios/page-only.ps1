# The window at rest on a page, for colour sampling.
Clear-Overlays
Start-Sleep -Seconds 8
Click 120 600; Start-Sleep -Milliseconds 500
Keys "^t"; Start-Sleep -Seconds 1; Keys "example.com{ENTER}"; Start-Sleep -Seconds 4; Shot "p0-page"
