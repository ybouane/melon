Start-Sleep -Seconds 4
try { $j = Invoke-RestMethod http://127.0.0.1:9333/json; foreach ($t in $j) { Note "$($t.type) | $($t.url) | $($t.webSocketDebuggerUrl)" } } catch { Note "cdp: $_" }
