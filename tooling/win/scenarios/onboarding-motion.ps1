# The first-run guide on a fresh profile, each step settled plus frames in the middle of its transitions (both the
# leaving and the arriving step move), for the side-by-side with macOS. Primary button's right end at (890, 593).
Start-Sleep -Seconds 4
Shot "ob1-welcome"
Click 860 593; Start-Sleep -Milliseconds 90; Shot "ob1to2-mid"; Start-Sleep -Milliseconds 1200; Shot "ob2-tour"
Click 860 593; Start-Sleep -Milliseconds 1500; Shot "ob3-terms"
Click 281 445; Start-Sleep -Milliseconds 600
Click 860 593; Start-Sleep -Milliseconds 3000; Shot "ob4-import"
Click 750 593; Start-Sleep -Milliseconds 90; Shot "ob4to5-mid"; Start-Sleep -Milliseconds 1500; Shot "ob5-next"
Click 860 593; Start-Sleep -Milliseconds 120; Shot "ob-closing"; Start-Sleep -Seconds 2; Shot "ob-browser"
