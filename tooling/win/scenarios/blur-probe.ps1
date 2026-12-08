# Does this machine blur anything behind a window? Two plain windows over the wallpaper: DWM's system backdrop (acrylic) and the older acrylic-behind accent.
(New-Object -ComObject Shell.Application).MinimizeAll(); Start-Sleep 2
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Windows.Forms; using System.Drawing;
public class Probe {
  [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h, int a, ref int v, int s);
  [DllImport("dwmapi.dll")] static extern int DwmExtendFrameIntoClientArea(IntPtr h, ref int[] m);
  [StructLayout(LayoutKind.Sequential)] struct Accent { public int State, Flags, Color, Anim; }
  [StructLayout(LayoutKind.Sequential)] struct Data { public int Attr; public IntPtr P; public int Size; }
  [DllImport("user32.dll")] static extern int SetWindowCompositionAttribute(IntPtr h, ref Data d);
  public static Form Make(int x, string mode) {
    var f = new Form(); f.StartPosition = FormStartPosition.Manual; f.Location = new Point(x, 200); f.Size = new Size(420, 420); f.FormBorderStyle = FormBorderStyle.None; f.BackColor = Color.Black; f.Show();
    if (mode == "sysbackdrop") {
      int t = 3; DwmSetWindowAttribute(f.Handle, 38, ref t, 4);
      int[] m = { -1, -1, -1, -1 }; DwmExtendFrameIntoClientArea(f.Handle, ref m);
    } else {
      var a = new Accent { State = mode == "acrylic" ? 4 : 3, Flags = 2, Color = 0x40000000, Anim = 0 };
      int sz = Marshal.SizeOf(a); IntPtr p = Marshal.AllocHGlobal(sz); Marshal.StructureToPtr(a, p, false);
      var d = new Data { Attr = 19, P = p, Size = sz }; SetWindowCompositionAttribute(f.Handle, ref d);
    }
    return f;
  }
}
'@
$a = [Probe]::Make(60, "sysbackdrop"); $b = [Probe]::Make(500, "acrylic")
foreach ($i in 1..8) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 250 }
function Abs($x, $y) { [void][Drive.N]::SetCursorPos($x, $y); Start-Sleep -Milliseconds 100; [Drive.N]::mouse_event(2, 0, 0, 0, 0); Start-Sleep -Milliseconds 40; [Drive.N]::mouse_event(4, 0, 0, 0, 0); Start-Sleep -Milliseconds 1200 }
Shot "blur-probe-inactive"
Abs 200 400; Shot "blur-probe-left-active"
Abs 700 400; Shot "blur-probe-right-active"

$a.Close(); $b.Close()
