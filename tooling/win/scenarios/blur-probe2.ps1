# Which route gives a real blur here? 1: system backdrop + host-backdrop-brush flag; 2: accent HOSTBACKDROP (5); 3: accent acrylic (4) with a red tint and no flags; 4: DwmEnableBlurBehindWindow.
(New-Object -ComObject Shell.Application).MinimizeAll(); Start-Sleep 2
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Windows.Forms; using System.Drawing;
public class Probe2 {
  [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h, int a, ref int v, int s);
  [DllImport("dwmapi.dll")] static extern int DwmExtendFrameIntoClientArea(IntPtr h, ref int[] m);
  [StructLayout(LayoutKind.Sequential)] struct Blur { public int Flags; public bool Enable; public IntPtr Rgn; public bool Transition; }
  [DllImport("dwmapi.dll")] static extern int DwmEnableBlurBehindWindow(IntPtr h, ref Blur b);
  [StructLayout(LayoutKind.Sequential)] struct Accent { public int State, Flags, Color, Anim; }
  [StructLayout(LayoutKind.Sequential)] struct Data { public int Attr; public IntPtr P; public int Size; }
  [DllImport("user32.dll")] static extern int SetWindowCompositionAttribute(IntPtr h, ref Data d);
  static void Accent_(IntPtr h, int state, int flags, int color) {
    var a = new Accent { State = state, Flags = flags, Color = color, Anim = 0 };
    int sz = Marshal.SizeOf(a); IntPtr p = Marshal.AllocHGlobal(sz); Marshal.StructureToPtr(a, p, false);
    var d = new Data { Attr = 19, P = p, Size = sz }; SetWindowCompositionAttribute(h, ref d);
  }
  public static Form Make(int x, int mode) {
    var f = new Form(); f.StartPosition = FormStartPosition.Manual; f.Location = new Point(x, 200); f.Size = new Size(340, 420); f.FormBorderStyle = FormBorderStyle.None; f.BackColor = Color.Black; f.Show();
    int one = 1, t = 3;
    if (mode == 1) { DwmSetWindowAttribute(f.Handle, 17, ref one, 4); DwmSetWindowAttribute(f.Handle, 38, ref t, 4); int[] m = { -1, -1, -1, -1 }; DwmExtendFrameIntoClientArea(f.Handle, ref m); }
    if (mode == 2) Accent_(f.Handle, 5, 0, unchecked((int)0x800000FF));
    if (mode == 3) Accent_(f.Handle, 4, 0, unchecked((int)0x800000FF));
    if (mode == 4) { var b = new Blur { Flags = 1, Enable = true, Rgn = IntPtr.Zero, Transition = false }; DwmEnableBlurBehindWindow(f.Handle, ref b); int[] m = { -1, -1, -1, -1 }; DwmExtendFrameIntoClientArea(f.Handle, ref m); }
    return f;
  }
}
'@
$w = foreach ($i in 1..4) { [Probe2]::Make(30 + ($i - 1) * 360, $i) }
foreach ($i in 1..8) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 250 }
Shot "blur-probe2"
$w | % { $_.Close() }
