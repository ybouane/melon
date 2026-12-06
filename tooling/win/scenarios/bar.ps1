# The command bar and the empty window, as on macOS.
Clear-Overlays
Start-Sleep -Seconds 6
Click 600 20; Shot "b01-start"
Keys "^t"; Start-Sleep -Seconds 1; Shot "b02-bar"
Keys "term"; Start-Sleep -Seconds 1; Shot "b03-filtered"
Keys "{ENTER}"; Start-Sleep -Seconds 5; Shot "b04-terminal"
Keys "^t"; Keys "exa"; Shot "b05-switch"
