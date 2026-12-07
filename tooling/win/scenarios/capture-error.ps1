# The recording error alert (Batch 15, D-42): run with MELON_TEST_RECORD_FAIL set.
Clear-Overlays
Start-Sleep -Seconds 4
Click 600 20; Keys "^t"; Keys "https://example.com{ENTER}"; Start-Sleep -Seconds 4
Click 1035 29; Start-Sleep -Seconds 2; Click 923 77; Start-Sleep -Seconds 2
Click 481 245; Start-Sleep -Seconds 3; Shot "e1-error"
