# The screenshot editor opens in Little Melon; expanding it to a tab must leave the window working (real clicks after).
Clear-Overlays
Start-Sleep -Seconds 6
Click 600 20; Keys "^t"; Keys "https://example.com{ENTER}"; Start-Sleep -Seconds 4
Click 700 450; Keys "^+s"; Start-Sleep -Seconds 2; Shot "e0-chooser"
Click 384 261; Start-Sleep -Seconds 6; Shot "e1-studio-peek"
Click 1106 103; Start-Sleep -Seconds 3; Shot "e2-after-expand"
Click 100 520; Start-Sleep -Seconds 2; Shot "e3-click-sidebar-tab"
Click 600 600; Start-Sleep -Seconds 1; Click 219 25; Start-Sleep -Seconds 2; Shot "e4-toggle-sidebar"
