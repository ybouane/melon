# Camera (Batch 15, F-81/D-40): the record chooser's "Include camera" with its preview and device menus, then a window
# recording with the bubble. Run with --melon-open https://example.com/ --use-fake-device-for-media-stream (Chrome's test
# camera); on the VM also --enable-features=RunVideoCaptureServiceInBrowserProcess --disable-features=MediaFoundationVideoCapture
# (its sandboxed capture service gives no frames). MELON_TEST_SHOW_HUD=1 shows the HUD and bubble in screenshots.
Clear-Overlays
Start-Sleep -Seconds 4
$main = Handle; function Handle { $main }
Start-Sleep -Seconds 4; Click 700 400
Click 1035 29; Start-Sleep -Seconds 2
Click 923 77; Start-Sleep -Seconds 2; Shot "c1-chooser"
# The switch is remembered: turned on only when it's off (its track is blue when on).
function Switch-Blue { $r = Rect; $bmp = New-Object System.Drawing.Bitmap 1, 1; $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($r.Left + 541, $r.Top + 315, 0, 0, (New-Object System.Drawing.Size 1, 1)); $c = $bmp.GetPixel(0, 0); $c.B -gt 200 -and $c.R -lt 80 }
if (-not (Switch-Blue)) { Click 480 315 }
Start-Sleep -Seconds 4; Shot "c2-camera-on"
# Record the window with it: the bubble at the window's bottom-left, dragged, Stop, the Video Studio with the camera.
Click 600 245; Start-Sleep -Seconds 6; Shot "c4-bubble"
Drag 99 661 700 -150; Start-Sleep -Seconds 2; Shot "c5-dragged"
Start-Sleep -Seconds 3
[void][Drive.N]::SetCursorPos(782, 38); Start-Sleep -Milliseconds 300
[Drive.N]::mouse_event(2, 0, 0, 0, 0); Start-Sleep -Milliseconds 60; [Drive.N]::mouse_event(4, 0, 0, 0, 0)
Start-Sleep -Seconds 12; Shot "c6-studio"
Start-Sleep -Seconds 4; Shot "c7-studio-later"
# The switch is remembered: turned off again for the shared profile (Little Melon's close first).
Click 1106 61; Start-Sleep -Seconds 2
Click 1035 29; Start-Sleep -Seconds 2
Click 923 77; Start-Sleep -Seconds 2
if (Switch-Blue) { Click 480 315 }
Start-Sleep -Seconds 1; Shot "c8-off"; Keys "{ESC}"
