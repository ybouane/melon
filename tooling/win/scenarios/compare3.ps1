# Settings, the tab switcher and a second tab, for the side-by-side with macOS. Needs a profile past the guide with
# one page open (compare2.ps1 leaves example.com). Clicks are window-relative for the 1200x760 window.
Clear-Overlays
Start-Sleep -Seconds 6
# A second page, from the sidebar's New Tab (the command bar).
Click 60 128; Start-Sleep -Seconds 1; Keys "wikipedia.org{ENTER}"; Start-Sleep -Seconds 6
Shot "e0-two-tabs"
# The tab switcher: hold Ctrl, press Tab.
KeyDown 0x11; KeyDown 0x09; KeyUp 0x09; Start-Sleep -Milliseconds 1200; Shot "e1-switcher"
KeyDown 0x09; KeyUp 0x09; Start-Sleep -Milliseconds 800; Shot "e2-switcher-next"
KeyUp 0x11; Start-Sleep -Seconds 1
# Settings from the sidebar's menu (its last item).
RightClick 120 500; Start-Sleep -Seconds 1; Shot "e3-menu"
Click 160 745; Start-Sleep -Seconds 2; Shot "e4-settings"
