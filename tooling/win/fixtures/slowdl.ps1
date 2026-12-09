# Serves /big.bin on http://127.0.0.1:8099/ slowly (about 2 MB a second, 300 MB), so a download stays in progress long enough to
# see its bar on the taskbar button.
$l = New-Object System.Net.HttpListener
$l.Prefixes.Add("http://127.0.0.1:8099/")
$l.Start()
$chunk = New-Object byte[] 262144
while ($true) {
  $c = $l.GetContext()
  try {
    $total = 300MB
    $c.Response.ContentType = "application/octet-stream"
    $c.Response.AddHeader("Content-Disposition", "attachment; filename=big.bin")
    $c.Response.ContentLength64 = $total
    $sent = 0
    while ($sent -lt $total) {
      $c.Response.OutputStream.Write($chunk, 0, $chunk.Length)
      $sent += $chunk.Length
      Start-Sleep -Milliseconds 125
    }
    $c.Response.Close()
  } catch { try { $c.Response.Abort() } catch {} }
}
