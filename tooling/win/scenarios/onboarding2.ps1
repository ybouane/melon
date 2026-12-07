# The first-run guide on a fresh profile, step by step, for the side-by-side with macOS (macshot onb-*).
Start-Sleep -Seconds 4
Shot "ob1-welcome"
Keys "{ENTER}"; Start-Sleep -Milliseconds 1500; Shot "ob2-tour"
Move-To 330 330; Start-Sleep -Milliseconds 700; Shot "ob2-tour-hover"
Keys "{ENTER}"; Start-Sleep -Milliseconds 1500; Shot "ob3-terms"
Click 425 509; Start-Sleep -Milliseconds 600; Shot "ob3-terms-agreed"
Click 940 653; Start-Sleep -Milliseconds 2500; Shot "ob4-import"
