# Pass 2: the VM now runs at 200% scale; scenario coordinates are in 100% pixels, so every move is scaled.
function Move-To($x, $y) { $r = Rect; $k = [Drive.N]::GetDpiForWindow((Handle)) / 96.0; [void][Drive.N]::SetCursorPos($r.Left + [int]($x * $k), $r.Top + [int]($y * $k)); Start-Sleep -Milliseconds 80 }
# Menus for the side-by-side with macOS: the burger (main) menu and each of its submenus, the sidebar's background
# menu, a tab row, a Space tile, the New Space "+", and the shortcut table (Ctrl+T, Alt+F). Any profile past the guide.
Clear-Overlays
Start-Sleep -Seconds 8
Click 700 400; Start-Sleep -Milliseconds 500
Keys "^t"; Start-Sleep -Seconds 1; Keys "example.com{ENTER}"; Start-Sleep -Seconds 5; Shot "n00-page"
RightClick 120 600; Start-Sleep -Seconds 1; Shot "n01-sidebar"
Keys "{ESC}"; Start-Sleep -Milliseconds 600
Click 187 25; Start-Sleep -Seconds 2; Shot "n02-burger"
foreach ($i in 0..7) {
  Keys "{ESC}{ESC}"; Start-Sleep -Milliseconds 600
  Click 700 400; Start-Sleep -Milliseconds 400
  Keys "%f"; Start-Sleep -Seconds 2
  $down = ""; foreach ($j in 0..$i) { $down += "{DOWN}" }
  Keys "$down{RIGHT}"; Start-Sleep -Seconds 1; Shot ("n03-sub$i")
}
Keys "{ESC}{ESC}"; Start-Sleep -Milliseconds 600
Click 700 400; Start-Sleep -Milliseconds 400
Keys "%f"; Start-Sleep -Seconds 2; Shot "n04-altf"
Keys "{ESC}"; Start-Sleep -Milliseconds 600
# A tab row, a Space tile, the "+" beside the Spaces, a pane's split options.
RightClick 100 260; Start-Sleep -Seconds 1; Shot "n05-tab"
Keys "{ESC}"; Start-Sleep -Milliseconds 600
RightClick 124 727; Start-Sleep -Seconds 1; Shot "n06-space"
Keys "{ESC}"; Start-Sleep -Milliseconds 600
# The sidebar toggle still works beside the burger.
Click 222 25; Start-Sleep -Seconds 1; Shot "n07-collapsed"
Click 55 25; Start-Sleep -Seconds 1
# The Back button's history menu, then a page asking for full screen (a click is the gesture it needs), and Esc.
RightClick 260 25; Start-Sleep -Seconds 1; Shot "n08-backmenu"
Keys "{ESC}"; Start-Sleep -Milliseconds 600
