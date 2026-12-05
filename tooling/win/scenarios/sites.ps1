# Real sites load and paint.
Clear-Overlays
Click 600 20
foreach ($i in 1..8) { Keys "^w" }
Keys "^t"; Keys "https://en.wikipedia.org/wiki/Melon"; Keys "{ENTER}"; Start-Sleep -Seconds 8; Shot "01-wikipedia"
Keys "^t"; Keys "https://github.com"; Keys "{ENTER}"; Start-Sleep -Seconds 10; Shot "02-github"
Keys "^t"; Keys "https://www.w3schools.com/tags/tag_body.asp"; Keys "{ENTER}"; Start-Sleep -Seconds 45; Shot "03-w3schools-45s"
