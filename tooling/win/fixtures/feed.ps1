# Serves a test update feed on http://127.0.0.1:8098/ from C:/Users/ybouane/melon-e2e/feed: /v1/updates/melon -> melon.json, other paths are files.
$l = New-Object System.Net.HttpListener
$l.Prefixes.Add("http://127.0.0.1:8098/")
$l.Start()
while ($true) {
  $c = $l.GetContext()
  $path = $c.Request.Url.AbsolutePath
  $file = if ($path -like "/v1/updates/melon*") { "melon.json" } else { $path.TrimStart("/") -replace "[^A-Za-z0-9._-]", "" }
  $full = Join-Path "C:/Users/ybouane/melon-e2e/feed" $file
  if (Test-Path $full) {
    $c.Response.ContentType = if ($file -like "*.json") { "application/json" } else { "application/octet-stream" }
    $s = [IO.File]::OpenRead($full)
    $c.Response.ContentLength64 = $s.Length
    $s.CopyTo($c.Response.OutputStream)
    $s.Close()
  } else { $c.Response.StatusCode = 404 }
  $c.Response.Close()
}
