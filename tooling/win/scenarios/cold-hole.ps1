# Cold start (restored tabs, the Core and pages still loading): the page area must never be a hole to the desktop.
foreach ($i in 1..14) { Shot ("cold-{0:00}" -f $i); Start-Sleep -Milliseconds 350 }
