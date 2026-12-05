# Switching between two tabs: a page hidden and shown again has to paint.
Clear-Overlays
Click 600 20
foreach ($i in 1..8) { Keys "^w" }
Keys "^t"; Keys "data:text/html,<title>Red</title><body bgcolor=red>"; Keys "{ENTER}"; Start-Sleep -Seconds 2; Shot "01-red"
Keys "^t"; Keys "data:text/html,<title>Green</title><body bgcolor=green>"; Keys "{ENTER}"; Start-Sleep -Seconds 2; Shot "02-green"
Click 80 169; Start-Sleep -Seconds 2; Shot "03-red-again"
Click 80 203; Start-Sleep -Seconds 2; Shot "04-green-again"
Click 128 58; Start-Sleep -Seconds 2; Shot "05-split"
Keys "^t"; Keys "{ESC}"; Start-Sleep -Seconds 2; Shot "06-after-overlay"
# The same with a real site hidden while it may still be loading.
Keys "^t"; Keys "https://www.w3schools.com/tags/tag_body.asp"; Keys "{ENTER}"; Start-Sleep -Seconds 8; Shot "07-site"
Click 80 169; Start-Sleep -Seconds 2; Shot "08-away"
Click 80 237; Start-Sleep -Seconds 3; Shot "09-site-again"
