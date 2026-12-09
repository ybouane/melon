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
# The screenshot editor opens in Little Melon; expanding it to a tab must leave the window working (real clicks after).
Clear-Overlays
Start-Sleep -Seconds 6
Click 600 20; Keys "^t"; Start-Sleep -Seconds 2; Keys "file:///C:/Users/ybouane/links.html{ENTER}"; Start-Sleep -Seconds 4
$out = ""; foreach ($q in Get-Process chrome) { $out += [W]::Dump([uint32]$q.Id) }; Note "NOPEEK"; Note $out
KeyDown 0x10; KeyDown 0x12; Click 333 96; KeyUp 0x12; KeyUp 0x10; Start-Sleep -Seconds 3
Shot "n1-peek"
$out = ""; foreach ($q in Get-Process chrome) { $out += [W]::Dump([uint32]$q.Id) }; Note "BEFORE"; Note $out
Click 1106 103; Start-Sleep -Seconds 6; Shot "n2-after-expand"
$out = ""; foreach ($q in Get-Process chrome) { $out += [W]::Dump([uint32]$q.Id) }; Note "AFTER"; Note $out
