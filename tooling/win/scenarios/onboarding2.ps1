# The first-run guide on a fresh profile, step by step, for the side-by-side with macOS (macshot onb-*).
# The guide is its own 920x640 window (as on macOS): its primary button's right end is at (890, 593).
Start-Sleep -Seconds 4
Shot "ob1-welcome"
Move-To 860 593; Start-Sleep -Milliseconds 600; Shot "ob1-hover"
Click 860 593; Start-Sleep -Milliseconds 1500; Shot "ob2-tour"
Move-To 190 270; Start-Sleep -Milliseconds 700; Shot "ob2-tour-hover"
Click 860 593; Start-Sleep -Milliseconds 1500; Shot "ob3-terms"
Click 281 445; Start-Sleep -Milliseconds 600; Shot "ob3-terms-agreed"
Click 860 593; Start-Sleep -Milliseconds 3000; Shot "ob4-import"
Move-To 750 593; Start-Sleep -Milliseconds 500; Shot "ob4-import-hover-skip"
Click 750 593; Start-Sleep -Milliseconds 1800; Shot "ob5-ready"
Click 860 593; Start-Sleep -Seconds 3; Shot "m1-start"
RightClick 120 500; Start-Sleep -Seconds 1; Shot "m2-sidebar-menu"
Keys "{ESC}"; Start-Sleep -Milliseconds 500
# localStorage commits are rate-limited (about 25 s here); the harness force-kills the browser when the scenario ends.
Start-Sleep -Seconds 40
