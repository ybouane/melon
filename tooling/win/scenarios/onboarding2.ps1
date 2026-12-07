# The first-run guide on a fresh profile, step by step, for the side-by-side with macOS (macshot onb-*).
# The card is 920x640 centred in the 1200x760 window: its primary button's right end is at (1030, 653).
Start-Sleep -Seconds 4
Shot "ob1-welcome"
Move-To 1000 653; Start-Sleep -Milliseconds 600; Shot "ob1-hover"
Click 1000 653; Start-Sleep -Milliseconds 1500; Shot "ob2-tour"
Move-To 330 330; Start-Sleep -Milliseconds 700; Shot "ob2-tour-hover"
Click 1000 653; Start-Sleep -Milliseconds 1500; Shot "ob3-terms"
Click 425 509; Start-Sleep -Milliseconds 600; Shot "ob3-terms-agreed"
Click 1000 653; Start-Sleep -Milliseconds 3000; Shot "ob4-import"
