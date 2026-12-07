# --melon-open https://example.com/ --melon-test-edit-pinned: the Edit Pinned Page dialog; then Share and the controls' ⋯ menu.
Clear-Overlays
Start-Sleep -Seconds 6
Shot "c0-edit-pinned"
Keys "{ESC}"; Start-Sleep -Seconds 1
Click 1035 28; Start-Sleep -Seconds 1
Click 1022 438; Start-Sleep -Seconds 1; Shot "c1-controls-more"
Keys "{ESC}"; Start-Sleep -Milliseconds 500; Keys "{ESC}"; Start-Sleep -Milliseconds 500
Click 1035 28; Start-Sleep -Seconds 1
Click 775 83; Start-Sleep -Seconds 3; Shot "c2-share"
Keys "{ESC}"; Start-Sleep -Seconds 1
