# A tab with history (example.com, then example.org in the same tab), kept for the next start (session2.ps1).
Clear-Overlays
Start-Sleep -Seconds 6
Click 700 400; Keys "^t"; Start-Sleep -Seconds 1
Keys "https://example.com/{ENTER}"; Start-Sleep -Seconds 4
Keys "^l"; Start-Sleep -Seconds 1
Keys "https://example.org/{ENTER}"; Start-Sleep -Seconds 6
Shot "s0-before"
Keys "^+q"; Start-Sleep -Seconds 6
