$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class TaskflowFrame {
  private delegate bool Callback(IntPtr h, IntPtr data);
  [DllImport("user32.dll")] private static extern bool EnumWindows(Callback cb, IntPtr data);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr h,System.Text.StringBuilder name,int n);
  [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr h,int cmd);
  public static void RevealPlayer(uint pid) {
    EnumWindows(delegate(IntPtr h,IntPtr data) {
      uint owner;
      GetWindowThreadProcessId(h,out owner);
      if(owner!=pid) return true;
      var name=new System.Text.StringBuilder(256);
      GetClassName(h,name,256);
      if(name.ToString()!="UnityWndClass") return true;
      ShowWindowAsync(h,4);
      return false;
    },IntPtr.Zero);
  }
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out Rect rect);
  public struct Rect {public int x,y,w,h;}
}
'@
[void][TaskflowFrame]::SetThreadDpiAwarenessContext([intptr](-4))
$root = (Get-Location).Path
$exe = Join-Path $root 'Windows\Game.exe'
$log = Join-Path $root 'player.log'
$player = Start-Process -FilePath $exe -WindowStyle Hidden -WorkingDirectory (Split-Path $exe) -PassThru -ArgumentList ('-screen-fullscreen 0 -screen-width 1280 -screen-height 720 -logFile "' + $log + '"')
try {
  $until = [DateTime]::UtcNow.AddSeconds(100)
  do {
    Start-Sleep -Milliseconds 50
    $player.Refresh()
    if ($player.HasExited) { throw 'Player exited before rendering' }
    $window = $player.MainWindowHandle
    if ($player.Path -ne $exe) { continue }
    if ($window -eq [intptr]::Zero) { [TaskflowFrame]::RevealPlayer($player.Id); continue }
    if (!$player.Responding) { continue }
    if (!(Test-Path -LiteralPath $log) -or !(Select-String -LiteralPath $log -Pattern 'UnloadTime:|first frame' -Quiet)) { continue }
    Start-Sleep -Milliseconds 1000
    $rect = New-Object TaskflowFrame+Rect
    if (![TaskflowFrame]::GetClientRect($window,[ref]$rect) -or $rect.w -lt 320 -or $rect.h -lt 200 -or $rect.w -gt 8192 -or $rect.h -gt 8192) { continue }
    $image = [Drawing.Bitmap]::new($rect.w,$rect.h)
    try {
      $graphics = [Drawing.Graphics]::FromImage($image)
      $dc = $graphics.GetHdc()
      try { $ok = [TaskflowFrame]::PrintWindow($window,$dc,3) }
      finally { $graphics.ReleaseHdc($dc); $graphics.Dispose() }
      if (!$ok) { continue }
      $colors = @{}
      for ($y=0; $y -lt $rect.h; $y+=32) {
        for ($x=0; $x -lt $rect.w; $x+=32) { $colors[$image.GetPixel($x,$y).ToArgb()] = 1 }
      }
      if ($colors.Count -lt 3) { continue }
      [IO.File]::WriteAllText((Join-Path $root 'player.pid'),[string]$player.Id)
      $image.Save((Join-Path $root 'first-frame.png'),[Drawing.Imaging.ImageFormat]::Png)
      return
    } finally { $image.Dispose() }
  } while ([DateTime]::UtcNow -lt $until)
  throw 'Player first frame timeout'
} finally {
  if (!$player.HasExited) {
    [void]$player.CloseMainWindow()
    if (!$player.WaitForExit(5000)) { $player.Kill(); $player.WaitForExit() }
  }
}
