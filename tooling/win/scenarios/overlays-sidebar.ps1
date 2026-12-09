# The sidebar hidden / floated / shown again (empty-sidebar bug), and what a page looks like under the overlays.
Clear-Overlays
Start-Sleep -Seconds 6
Click 600 20; Keys "^t"; Start-Sleep -Seconds 2; Keys "file:///C:/Users/ybouane/probe.html{ENTER}"; Start-Sleep -Seconds 4
Shot "a-page"
foreach ($i in 1..3) {
  Click 219 25; Start-Sleep -Milliseconds 900
  Move-To 300 400; Start-Sleep -Milliseconds 300; Move-To 4 400; Start-Sleep -Milliseconds 900
  Move-To 700 400; Start-Sleep -Milliseconds 700
  Click 55 25; Start-Sleep -Milliseconds 1000
}
Shot "b-shown-again"
Keys "^,"; Start-Sleep -Seconds 2; Shot "c-settings"; Keys "{ESC}"; Start-Sleep -Seconds 1
Keys "^t"; Start-Sleep -Seconds 1; Shot "d-cmdbar"; Keys "{ESC}"; Start-Sleep -Seconds 1
Keys "^+s"; Start-Sleep -Milliseconds 120; Shot "e-chooser-early"; Start-Sleep -Seconds 1; Shot "e-chooser"; Keys "{ESC}"
