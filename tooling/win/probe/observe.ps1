# Scenario: measure Melon's own window with bprobe's observe mode (an animated, high-contrast window sits just behind it).
Start-Sleep ([int]($env:OBS_SETTLE))
$h = Handle
Note "melon hwnd $h"
$ops = "m:init,deactivate,m:deact,activate,m:act,move,m:move,resize,m:resize,maximize,m:max,restore,m:restore"
if ($env:OBS_OPS) { $ops = $env:OBS_OPS }
$args2 = @("--hwnd", "$h", "--name", $env:OBS_NAME, "--out", $env:OBS_OUT, "--build", $env:OBS_BUILD, "--ops", $ops)
Start-Process -FilePath "C:\Users\ybouane\melon-port\probe\bprobe.exe" -ArgumentList $args2 -Wait
Shot "melon-after"
