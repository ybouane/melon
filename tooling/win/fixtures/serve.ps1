# Serves login.html from this folder on http://127.0.0.1:8099/ (password managers ignore file:// pages).
$l = New-Object System.Net.HttpListener
$l.Prefixes.Add("http://127.0.0.1:8099/")
$l.Start()
while ($true) {
  $c = $l.GetContext()
  $name = $c.Request.Url.AbsolutePath.TrimStart("/"); if ($name -notmatch "^[a-z]+\.html$" -or -not (Test-Path (Join-Path "C:/Users/ybouane" $name))) { $name = "login.html" }
  $b = [IO.File]::ReadAllBytes((Join-Path "C:/Users/ybouane" $name))
  $c.Response.ContentType = "text/html"
  $c.Response.OutputStream.Write($b, 0, $b.Length)
  $c.Response.Close()
}
