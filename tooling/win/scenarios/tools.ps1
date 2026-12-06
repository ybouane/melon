# The Core and the tool tabs: the first Space comes from the Core, then tools open from the command bar.
Clear-Overlays
Start-Sleep -Seconds 6
Click 600 20; State "start"; Shot "t01-start"
Keys "^t"; Start-Sleep -Seconds 1; Shot "t02-bar"
Click 367 235; Start-Sleep -Seconds 5; Shot "t03-terminal"
Keys "echo typed-without-clicking{ENTER}"; Start-Sleep -Seconds 1; Shot "t04-typed"
function New-Tool($x, $y) { Click 66 165; Start-Sleep -Seconds 1; Click $x $y; Start-Sleep -Seconds 6 }
New-Tool 832 235; Shot "t05-files"
New-Tool 677 235; Shot "t06-editor"
New-Tool 522 235; Shot "t07-agent"
New-Tool 367 305; Shot "t08-git"
State "end"
