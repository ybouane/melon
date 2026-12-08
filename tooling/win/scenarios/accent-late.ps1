# Apply the accent acrylic to the running browser window from outside, to tell "wrong order inside the app" from "this surface cannot take it".
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public class Late {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint f);
  [StructLayout(LayoutKind.Sequential)] struct Accent { public int State, Flags, Color, Anim; }
  [StructLayout(LayoutKind.Sequential)] struct Data { public int Attr; public IntPtr P; public int Size; }
  [DllImport("user32.dll")] static extern int SetWindowCompositionAttribute(IntPtr h, ref Data d);
  [DllImport("dwmapi.dll")] static extern int DwmExtendFrameIntoClientArea(IntPtr h, ref int[] m);
  public static int Extend(IntPtr h, int v) { int[] m = { v, v, v, v }; return DwmExtendFrameIntoClientArea(h, ref m); }
  public static int Set(IntPtr h, int state, int flags, int color) {
    var a = new Accent { State = state, Flags = flags, Color = color, Anim = 0 };
    int sz = Marshal.SizeOf(a); IntPtr p = Marshal.AllocHGlobal(sz); Marshal.StructureToPtr(a, p, false);
    var d = new Data { Attr = 19, P = p, Size = sz }; return SetWindowCompositionAttribute(h, ref d);
  }
}
'@
Start-Sleep 6
$h = Handle
Note "hwnd $h"
Shot "late-0-before"
function Fg($label) { $f = [Late]::GetForegroundWindow(); Note "$label foreground=$f root=$([Late]::GetAncestor($f, 2)) melon=$h" }
Fg "start"
Click 100 300; Start-Sleep 1; Fg "after sidebar click"
Note ("extendAll " + [Late]::Extend($h, -1)); Start-Sleep 1
Note ("acrylic " + [Late]::Set($h, 4, 0, 0x990000FF)); Start-Sleep 2
Shot "late-1-active-acrylic"; Fg "shot1"
Click 700 400; Start-Sleep 1; Fg "after page click"
Shot "late-2-after-page-click"
Click 100 300; Start-Sleep 1; Fg "sidebar again"
Shot "late-3-sidebar-again"
