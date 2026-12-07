# States for the side-by-side with the macOS app on a profile past the first-run guide: start page, command bar, page
# controls, a loaded page and Settings. Clicks are window-relative for the 1196x756 first-run window.
Clear-Overlays
Start-Sleep -Seconds 6
Shot "d0-start"
Click 662 28; Start-Sleep -Seconds 1; Shot "d1-bar"
Click 1150 700; Start-Sleep -Milliseconds 800
Click 1033 24; Start-Sleep -Seconds 1; Shot "d2-controls"
Click 600 650; Start-Sleep -Milliseconds 800
Click 715 419; Start-Sleep -Milliseconds 500; Keys "example.com{ENTER}"; Start-Sleep -Seconds 5; Shot "d3-page"
Click 1033 24; Start-Sleep -Seconds 1; Shot "d4-controls-page"
Click 600 650; Start-Sleep -Milliseconds 800
RightClick 120 500; Start-Sleep -Seconds 1; Shot "d5-menu"
