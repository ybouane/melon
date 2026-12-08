# Lists the browser window's child windows, to see whether a page is a window of its own.
Clear-Overlays
Start-Sleep -Seconds 8
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices;
public class W { public delegate bool CB(IntPtr h, IntPtr l);
 [DllImport("user32")] public static extern bool EnumWindows(CB c, IntPtr l);
 [DllImport("user32")] public static extern bool EnumChildWindows(IntPtr p, CB c, IntPtr l);
 [DllImport("user32")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
 [DllImport("user32")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
 [DllImport("user32")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
 [DllImport("user32")] public static extern int GetWindowLong(IntPtr h, int i);
 public struct RECT { public int l,t,r,b; }
 public static string Dump(uint pid){ var sb=new StringBuilder();
  EnumWindows((h,l)=>{ uint p; GetWindowThreadProcessId(h,out p); if(p!=pid||!IsWindowVisible(h)) return true;
    var c=new StringBuilder(128); GetClassName(h,c,128); RECT r; GetWindowRect(h,out r);
    sb.AppendLine("TOP "+c+" "+r.l+","+r.t+" "+(r.r-r.l)+"x"+(r.b-r.t)+" ex="+GetWindowLong(h,-20).ToString("x"));
    EnumChildWindows(h,(ch,l2)=>{ var cc=new StringBuilder(128); GetClassName(ch,cc,128); RECT rr; GetWindowRect(ch,out rr);
      sb.AppendLine("  CHILD "+cc+" "+rr.l+","+rr.t+" "+(rr.r-rr.l)+"x"+(rr.b-rr.t)+" vis="+IsWindowVisible(ch)+" ex="+GetWindowLong(ch,-20).ToString("x")); return true;}, IntPtr.Zero);
    return true;}, IntPtr.Zero); return sb.ToString(); } }
"@
$out = ""
foreach ($p in Get-Process chrome) { $out += [W]::Dump([uint32]$p.Id) }
Set-Content -Path "$env:TEMP\hwndtree.txt" -Value $out
Note $out
