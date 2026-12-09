# Floating sidebar (own buttons, window's static), maximized glass, then the Window screenshot's corners.
Clear-Overlays
Start-Sleep -Seconds 6
Click 219 25; Start-Sleep -Milliseconds 1200
Move-To 300 400; Start-Sleep -Milliseconds 300; Move-To 4 400; Start-Sleep -Milliseconds 60; Shot "f1-float-mid"; Start-Sleep -Milliseconds 800; Shot "f2-float"
Move-To 700 400; Start-Sleep -Milliseconds 900; Shot "f3-float-gone"
Click 55 25; Start-Sleep -Milliseconds 1200; Shot "f4-shown"
Click 1146 14; Start-Sleep -Seconds 2; Shot "g1-maximized"
Click 1146 14; Start-Sleep -Seconds 2; Shot "g2-restored"
Click 600 20; Keys "^t"; Keys "https://example.com{ENTER}"; Start-Sleep -Seconds 4
Click 700 450; Keys "^+s"; Start-Sleep -Seconds 2; Click 454 217; Start-Sleep -Seconds 6; Shot "w1-window-shot"
