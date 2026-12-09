# System audio in a recording on the 200% VM. Run with WINREC_ARGS="--remote-debugging-port=9333 --autoplay-policy=no-user-gesture-required" and RECAUDIO=display|tab|window
# (an environment variable cannot reach the VM: the scope is the scenario's $scope below, edited by the copy that runs it).
# An 880 Hz tone plays from outside Melon (SoundPlayer); a 440 Hz tone plays inside the page. A tab or window recording must hold
# only the 440 Hz page tone; a full-screen one both.
$scope = "SCOPE"
Skip-Guide
[void](Eval "localStorage.setItem('melon.record.systemAudio', '1')")   # on, whatever an earlier run left
Clear-Overlays
$wav = "$env:USERPROFILE\tone880.wav"   # 880 Hz, 90 s, mono 48 kHz: copied to the VM beforehand (a PowerShell loop is too slow)
$html = "$env:USERPROFILE\tone440.html"
'<title>tone 440</title><body style="background:#123;color:#fff;font:40px sans-serif"><p id=s>click to play 440 Hz</p><script>const go=()=>{if(window.c)return;window.c=1;const c=new AudioContext(),o=c.createOscillator(),g=c.createGain();g.gain.value=0.3;o.frequency.value=440;o.connect(g).connect(c.destination);o.start();s.textContent="playing 440 Hz"};onclick=go;go()</script>' | Set-Content -Encoding utf8 $html
Click 600 20; Keys "^t"; Keys "file:///C:/Users/ybouane/tone440.html{ENTER}"; Start-Sleep -Seconds 3
Click 500 400; Start-Sleep -Seconds 1
(New-Object Media.SoundPlayer $wav).Play()
Start-Sleep -Seconds 1
# The page controls and the chooser by their labels (a coordinate click is lost now and then when another program takes focus).
function Press([string]$label) { Eval "(() => { const b = [...document.querySelectorAll('button')].find((x) => (x.getAttribute('aria-label') || x.textContent || '').trim().startsWith('$label')); if (b) b.click(); return !!b; })()" }
Note ("controls: " + (Eval "(() => { document.querySelector('.page-controls').click(); return true; })()")); Start-Sleep -Seconds 1
Note ("record: " + (Press "Record")); Start-Sleep -Seconds 2
Shot "b0-chooser-audio-on"
$label = @{ tab = "Tab"; window = "Window"; display = "Full Screen" }[$scope]
Note ("scope: " + (Press $label)); Start-Sleep -Seconds 8; Shot "b1-recording"
# a visible click in the page (its click ring is checked in the video), then Stop on the HUD (always-on-top pill, top centre of the
# 2030-px-wide display; it is left out of screenshots): physical pixels (1130, 76)
Move-To 300 300; Start-Sleep -Milliseconds 600; Move-To 600 330; [Drive.N]::mouse_event(2, 0, 0, 0, 0); Start-Sleep -Milliseconds 120; [Drive.N]::mouse_event(4, 0, 0, 0, 0); Start-Sleep -Seconds 4
[void][Drive.N]::SetCursorPos(1130, 76); Start-Sleep -Milliseconds 400; [Drive.N]::mouse_event(2, 0, 0, 0, 0); Start-Sleep -Milliseconds 60; [Drive.N]::mouse_event(4, 0, 0, 0, 0)
Start-Sleep -Seconds 10; Shot "b3-studio"
