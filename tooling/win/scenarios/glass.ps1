# The glass: a bright striped window is put behind the shell, and its colours must show through the sidebar.
Clear-Overlays
$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = 'None'; $form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point 0, 0; $form.Size = New-Object System.Drawing.Size 1500, 860
$i = 0
foreach ($c in 'Red', 'Lime', 'Blue', 'Yellow', 'Magenta', 'Cyan') {
  $panel = New-Object System.Windows.Forms.Panel
  $panel.BackColor = [System.Drawing.Color]::$c; $panel.Bounds = New-Object System.Drawing.Rectangle 0, ($i * 144), 1500, 144
  $form.Controls.Add($panel); $i++
}
$form.Show(); [System.Windows.Forms.Application]::DoEvents()
Start-Sleep -Seconds 1
Add-Type -Name F -Namespace Drive -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h);'
Click 600 20; [void][Drive.F]::SetForegroundWindow((Handle)); Click 600 20
foreach ($n in 1..10) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 200 }
State "over stripes"; Shot "01-over-stripes"
$form.Close()
