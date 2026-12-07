# The start page as a tab and the empty Space, for the side-by-side with macOS. Run on a profile just past the guide
# (onboarding2.ps1 on a fresh profile): the first window opens one New Tab, as macOS's does without a session.
Clear-Overlays
Start-Sleep -Seconds 6
Shot "g0-newtab"
# The start page's field goes somewhere in the same tab.
Click 715 419; Start-Sleep -Milliseconds 500; Keys "example.org{ENTER}"; Start-Sleep -Seconds 5; Shot "g1-page"
# Closing the last tab leaves the Space empty.
Keys "^w"; Start-Sleep -Seconds 2; Shot "g2-empty"
