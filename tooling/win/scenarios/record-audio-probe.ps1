# Record chooser with the system-audio switch: opens Controls > Record and shots the chooser. Run with WINREC_ARGS=--remote-debugging-port=9333.
# The VM is at 200%: the window is ~1015 logical px wide, so the controls button is at (883, 23).
Skip-Guide
Clear-Overlays
Click 600 20; Keys "^t"; Keys "https://example.com{ENTER}"; Start-Sleep -Seconds 4
Click 883 23; Start-Sleep -Seconds 2; Shot "a0-controls"
Click 776 79; Start-Sleep -Seconds 2; Shot "a1-record-chooser"
