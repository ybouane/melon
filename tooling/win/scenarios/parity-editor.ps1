# Space editor: New Space (Ctrl+Alt+N), scrolled to Icon / Profile (upload image, New Profile alert).
Clear-Overlays
Start-Sleep -Seconds 8
Click 600 20
Keys "^%n"; Start-Sleep -Seconds 2; Shot "pe01-top"
function Wheel($n) { Move-To 1000 500; foreach ($i in 1..$n) { [Drive.N]::mouse_event(0x800, 0, 0, -120, 0); Start-Sleep -Milliseconds 60 }; Start-Sleep -Milliseconds 600 }
Wheel 6; Shot "pe02-mid"
Wheel 12; Shot "pe03-bottom"
Click 1188 1151; Start-Sleep -Seconds 1; Shot "pe04-profile-menu"
Click 855 1395; Start-Sleep -Seconds 1; Shot "pe05-newprofile"
Keys "Work"; Shot "pe06-typed"
Keys "{ENTER}"; Start-Sleep -Seconds 2; Shot "pe07-created"
