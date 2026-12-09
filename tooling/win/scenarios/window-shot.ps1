# The Window screenshot: its corners must be transparent in the studio's picture (the studio shows its backdrop in them).
Clear-Overlays
Start-Sleep -Seconds 6
Click 600 20; Keys "^t"; Keys "https://example.com{ENTER}"; Start-Sleep -Seconds 4
Click 700 450; Keys "^+s"; Start-Sleep -Seconds 2; Shot "w0-chooser"; Click 454 217; Start-Sleep -Seconds 6; Shot "w1-window-shot"
