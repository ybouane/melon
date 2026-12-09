# The downloads popover (header buttons, muted text), then a resized window with the sidebar hidden and shown again.
Clear-Overlays
Start-Sleep -Seconds 6
Click 600 20; Keys "^t"; Start-Sleep -Seconds 2; Keys "file:///C:/Users/ybouane/probe.html{ENTER}"; Start-Sleep -Seconds 4
Click 463 226; Start-Sleep -Seconds 3
Click 1007 24; Start-Sleep -Seconds 1; Shot "a-downloads"
Keys "{ESC}"; Start-Sleep -Milliseconds 500
Drag 1198 758 -250 -150; Start-Sleep -Seconds 2
foreach ($i in 1..2) {
  Click 219 25; Start-Sleep -Milliseconds 900
  Move-To 300 300; Start-Sleep -Milliseconds 300; Move-To 4 300; Start-Sleep -Milliseconds 900
  Move-To 600 300; Start-Sleep -Milliseconds 700
  Click 55 25; Start-Sleep -Milliseconds 1000
}
Shot "b-resized-shown"
Keys "^/"; Start-Sleep -Milliseconds 900; Shot "c-key-hidden"; Keys "^/"; Start-Sleep -Milliseconds 900; Shot "d-key-shown"
