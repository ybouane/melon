# The taskbar button: the agent badge (--melon-test-badge=done,3 gives a green "3"), a download's progress bar (needs
# fixtures/slowdl.ps1 on port 8099), and the Jump List (right click on the button: New Window / New Private Window).
Clear-Overlays
Start-Sleep -Seconds 4
Shot "t0-badge"
Click 600 20; Keys "^t"; Start-Sleep -Seconds 2; Keys "http://127.0.0.1:8099/big.bin{ENTER}"; Start-Sleep -Seconds 8
Shot "t1-download"
Start-Sleep -Seconds 5
Shot "t2-download-later"
