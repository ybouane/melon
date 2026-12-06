# A Space made with separate cookies browses in its own profile; the others share the default one. Needs the two
# Spaces space.ps1 leaves, and adds a third. Closing writes the profiles out.
Clear-Overlays
Start-Sleep -Seconds 6
Click 600 20
Click 26 736; Start-Sleep -Seconds 1; Keys "^t"; Keys "example.org{ENTER}"; Start-Sleep -Seconds 5; Shot "p01-first"
# The new-Space button follows the two Spaces; space, then Tab to the checkbox.
Click 98 736; Start-Sleep -Seconds 1; Keys "Own{TAB}{TAB} {ENTER}"; Start-Sleep -Seconds 3
Keys "^t"; Keys "example.net{ENTER}"; Start-Sleep -Seconds 5; Shot "p02-second"
Click 26 736; Start-Sleep -Seconds 2; Shot "p03-back"
$r = Rect; Click (($r.Right - $r.Left) - 27) 24; Start-Sleep -Seconds 12
Note "exited=$($p.HasExited)"
Get-ChildItem C:/Users/ybouane/melon-shell-profile -Directory | Where-Object { $_.Name -like 'melon-*' -or $_.Name -eq 'Default' } | ForEach-Object {
  $h = Join-Path $_.FullName 'History'
  $text = if (Test-Path $h) { [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($h)) } else { '' }
  Note "$($_.Name): org=$($text.Contains('example.org')) net=$($text.Contains('example.net'))"
}
