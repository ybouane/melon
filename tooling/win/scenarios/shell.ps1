# melon_shell: the React shell UI. Opens two tabs through the command bar, splits them and takes screenshots.
Clear-Overlays
Click 600 20; State "start"; Shot "01-start"
Keys "^t"; Shot "02-commandbar"
Keys "example.com"; Keys "{ENTER}"; Start-Sleep -Seconds 4; State "after first tab"; Shot "03-first-tab"
# From inside the page: the shortcut has to travel through the shell.
Click 700 400; Keys "^t"; Shot "04-bar-over-page"
Keys "data:text/html,<title>Second</title><body style='background:%2325c0e0'><h1>Second page</h1><input autofocus>"; Keys "{ENTER}"; Start-Sleep -Seconds 2; Shot "05-second-tab"
Keys "typing in the page"; Shot "06-typing"
# The split button, in the sidebar's controls.
Click 222 58; Start-Sleep -Seconds 1; Shot "07-split"
$r = Rect; $w = $r.Right - $r.Left
$mid = 244 + [int](($w - 244 - 8 - 8) / 2) + 4
Drag $mid 400 160 0; Shot "08-divider"
DoubleClick 600 20; State "maximized"; Shot "09-maximized"
DoubleClick 600 20; State "restored"
Drag 2 400 60 0; State "left edge"
Drag 600 20 40 30; State "title drag"; Shot "10-moved"
# A tab's menu makes it a Favorite tile; the sidebar toggle hides and shows the sidebar.
RightClick 90 203; Shot "10a-menu"; Click 100 215; Shot "10b-favorite"
Click 21 20; Shot "10c-collapsed"; Click 21 20; Shot "10d-sidebar"
Click 700 400; Keys "^w"; Start-Sleep -Seconds 1; Shot "11-closed"
function Size { $r = Rect; ($r.Right - $r.Left) }
$w = Size; Click ($w - 73) 24; Start-Sleep -Seconds 1; State "maximize button"
$w = Size; Click ($w - 73) 24; Start-Sleep -Seconds 1; State "restore button"
$w = Size; Click ($w - 119) 24; Start-Sleep -Seconds 1; State "minimize button"
[void][Drive.N]::ShowWindow((Handle), 9); Start-Sleep -Seconds 1; Shot "12-back"
$w = Size; Click ($w - 27) 24; Start-Sleep -Seconds 2; Note "close button: exited=$($p.HasExited)"
