# Input and screenshot helpers for test scenarios, dot-sourced in the desktop session by run.sh.
# A scenario sees $p (the started process), and uses these. All coordinates are physical pixels relative to its window.
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
Add-Type -Name N -Namespace Drive -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, int data, System.IntPtr extra);
[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, System.IntPtr extra);
[DllImport("user32.dll")] public static extern bool GetWindowRect(System.IntPtr h, out RECT r);
[DllImport("user32.dll")] public static extern bool IsZoomed(System.IntPtr h);
[DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);
[DllImport("user32.dll")] public static extern int GetWindowLong(System.IntPtr h, int index);
[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int cmd);
[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetDpiForWindow(System.IntPtr h);
public struct RECT { public int Left, Top, Right, Bottom; }
public delegate bool EnumProc(System.IntPtr h, System.IntPtr l);
[DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, System.IntPtr l);
[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint pid);
[DllImport("user32.dll")] static extern bool IsWindowVisible(System.IntPtr h);
// The biggest visible top-level window of the process (a program with a HUD, a console or a bubble has several).
public static System.IntPtr BiggestWindow(uint pid) {
  System.IntPtr best = System.IntPtr.Zero; long area = 0;
  EnumWindows((h, l) => {
    uint owner; GetWindowThreadProcessId(h, out owner);
    RECT r;
    if (owner == pid && IsWindowVisible(h) && GetWindowRect(h, out r)) {
      long a = (long)(r.Right - r.Left) * (r.Bottom - r.Top);
      if (a > area) { area = a; best = h; }
    }
    return true;
  }, System.IntPtr.Zero);
  return best;
}
'@
[void][Drive.N]::SetProcessDPIAware()

function Note($text) { "$text" | Out-File -Append -Encoding utf8 "$run/scenario.log" }
# The program's window: not the HUD, a console that came with the launch or a bubble, which Windows may call the main window.
function Handle {
  $p.Refresh()
  $h = [Drive.N]::BiggestWindow([uint32]$p.Id)
  if ($h -ne [IntPtr]::Zero) { $h } else { $p.MainWindowHandle }
}
function Rect { $r = New-Object Drive.N+RECT; [void][Drive.N]::GetWindowRect((Handle), [ref]$r); $r }
function State($label) {
  $r = Rect
  Note ("{0}: running={1} rect={2},{3} {4}x{5} zoomed={6} iconic={7} foreground={8} dpi={9}" -f $label, (-not $p.HasExited),
    $r.Left, $r.Top, ($r.Right - $r.Left), ($r.Bottom - $r.Top), [Drive.N]::IsZoomed((Handle)), [Drive.N]::IsIconic((Handle)),
    ([Drive.N]::GetForegroundWindow() -eq (Handle)), [Drive.N]::GetDpiForWindow((Handle)))
}
# Scenario coordinates are physical pixels at 100% scale: on a scaled display (200% = 192 dpi) they are multiplied by the window's scale.
function Zoom { $d = [Drive.N]::GetDpiForWindow((Handle)); if ($d -gt 0) { $d / 96.0 } else { 1.0 } }
function Move-To($x, $y) { $r = Rect; $z = Zoom; [void][Drive.N]::SetCursorPos($r.Left + [int]($x * $z), $r.Top + [int]($y * $z)); Start-Sleep -Milliseconds 80 }
function Click($x, $y) { Move-To $x $y; [Drive.N]::mouse_event(2, 0, 0, 0, 0); Start-Sleep -Milliseconds 40; [Drive.N]::mouse_event(4, 0, 0, 0, 0); Start-Sleep -Milliseconds 400 }
function Wheel($x, $y, $notches) { Move-To $x $y; [Drive.N]::mouse_event(0x800, 0, 0, (-120 * $notches), 0); Start-Sleep -Milliseconds 300 }
function RightClick($x, $y) { Move-To $x $y; [Drive.N]::mouse_event(8, 0, 0, 0, 0); Start-Sleep -Milliseconds 40; [Drive.N]::mouse_event(16, 0, 0, 0, 0); Start-Sleep -Milliseconds 500 }
function DoubleClick($x, $y) { Move-To $x $y; foreach ($i in 1..2) { [Drive.N]::mouse_event(2, 0, 0, 0, 0); [Drive.N]::mouse_event(4, 0, 0, 0, 0); Start-Sleep -Milliseconds 60 }; Start-Sleep -Milliseconds 600 }
# Press at (x, y), move by (dx, dy) in steps, release. The rect is read once: the window itself may be what moves.
function Drag([int]$x, [int]$y, [int]$dx, [int]$dy) {
  $r = Rect; $z = Zoom; $sx = $r.Left + [int]($x * $z); $sy = $r.Top + [int]($y * $z); $dx = [int]($dx * $z); $dy = [int]($dy * $z)
  [void][Drive.N]::SetCursorPos($sx, $sy); Start-Sleep -Milliseconds 150
  [Drive.N]::mouse_event(2, 0, 0, 0, 0); Start-Sleep -Milliseconds 120
  foreach ($i in 1..12) { [void][Drive.N]::SetCursorPos($sx + [int]($dx * $i / 12), $sy + [int]($dy * $i / 12)); [Drive.N]::mouse_event(1, 0, 0, 0, 0); Start-Sleep -Milliseconds 40 }
  [Drive.N]::mouse_event(4, 0, 0, 0, 0); Start-Sleep -Milliseconds 600
}
# SendKeys syntax: ^k is Ctrl+K, {ESC}.
# Presses a key by its virtual-key code and leaves it held, or lets it go.
function KeyDown([byte]$vk) { [Drive.N]::keybd_event($vk, 0, 0, [IntPtr]::Zero); Start-Sleep -Milliseconds 150 }
function KeyUp([byte]$vk) { [Drive.N]::keybd_event($vk, 0, 2, [IntPtr]::Zero); Start-Sleep -Milliseconds 300 }
function Keys($keys) { [System.Windows.Forms.SendKeys]::SendWait($keys); Start-Sleep -Milliseconds 500 }
function Shot($name) {
  $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
  $bmp.Save("$run/shot-$name.png"); $g.Dispose(); $bmp.Dispose()
}
# Minimize windows that stay on top (Task Manager) so clicks and screenshots reach the program under test.
function Clear-Overlays {
  # The VM session's own windows (a terminal, Settings) stay out of the shots.
  Get-Process WindowsTerminal, SystemSettings -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } |
    ForEach-Object { [void][Drive.N]::ShowWindow($_.MainWindowHandle, 6) }
  Get-Process Taskmgr -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } |
    ForEach-Object { Note "minimize taskmgr: $([Drive.N]::ShowWindow($_.MainWindowHandle, 6))" }
  # The console the launch gives the program (titled with its path, "Select ..." once something is clicked in it) sits over the window.
  Get-Process chrome -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.MainWindowTitle -like '*chrome.exe' -or $_.MainWindowTitle -like 'Select *') } |
    ForEach-Object { [void][Drive.N]::ShowWindow($_.MainWindowHandle, 6) }
  Start-Sleep -Milliseconds 600
}

# Page-side JavaScript in the shell UI (needs --remote-debugging-port=9333) and a way past the first-run guide on a fresh profile.
function Eval([string]$js, [int]$at = 0) {
  $t = @((Invoke-RestMethod http://127.0.0.1:9333/json) | Where-Object { $_.url -like "chrome://melon-shell*" -and $_.type -eq "page" })[$at]
  $ws = New-Object System.Net.WebSockets.ClientWebSocket
  $ws.ConnectAsync([Uri]$t.webSocketDebuggerUrl, [Threading.CancellationToken]::None).Wait()
  $msg = @{ id = 1; method = "Runtime.evaluate"; params = @{ expression = $js; returnByValue = $true; awaitPromise = $true } } | ConvertTo-Json -Depth 5 -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($msg)
  $ws.SendAsync([ArraySegment[byte]]::new($bytes), [Net.WebSockets.WebSocketMessageType]::Text, $true, [Threading.CancellationToken]::None).Wait()
  $buf = New-Object byte[] 262144; $out = ""
  do { $r = $ws.ReceiveAsync([ArraySegment[byte]]::new($buf), [Threading.CancellationToken]::None); $r.Wait(); $out += [Text.Encoding]::UTF8.GetString($buf, 0, $r.Result.Count) } while (-not $r.Result.EndOfMessage)
  $ws.Dispose()
  return (($out | ConvertFrom-Json).result.result.value)
}
function Skip-Guide {
  # The shell UI may still be starting (a first launch after a deploy takes a while): retry for a minute.
  foreach ($i in 1..30) {
    try { [void](Eval "(() => { localStorage.setItem('melon.onboarded', '1'); setTimeout(() => location.reload(), 50); return 'ok'; })()"); break } catch { Start-Sleep -Seconds 2 }
  }
  Start-Sleep -Seconds 6
}
