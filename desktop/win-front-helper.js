"use strict";

// The persistent Windows front-window helper's PowerShell program and the
// command line that starts it (see the long note above ensureWinFrontHelper
// in main.js for the protocol).
//
// The program travels in -EncodedCommand, NOT on stdin via "-Command -".
// With "-Command -" PowerShell itself reads the program from the same stdin
// the helper uses for its "FRONT" requests, and it swallows a request that
// is written right behind the program: the helper's first lookup was never
// answered, hit its timeout, the helper was killed and restarted, and the
// next first lookup was swallowed the same way — every Windows front-window
// lookup returned nothing and every paste failed with "no-target". With the
// program off stdin, stdin carries only requests and the first one is
// answered as soon as the helper has started (~0.9 s measured, compile
// included).
//
// -EncodedCommand makes PowerShell write a CLIXML preamble to stderr; main.js
// drains stderr, so it is inert.

const WIN_FRONT_HELPER_SCRIPT = `
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class TWindow {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr hWnd, out int lpdwProcessId);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder text, int count);
}
"@
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($line -eq $null) { break }
  if ($line -ne "FRONT") { continue }
  try {
    $hwnd = [TWindow]::GetForegroundWindow()
    # NOT $pid — that is a READ-ONLY automatic variable holding the
    # id of this PowerShell process itself.
    $procId = 0
    [TWindow]::GetWindowThreadProcessId($hwnd, [ref]$procId) | Out-Null
    $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
    $titleSb = New-Object System.Text.StringBuilder 4096
    [TWindow]::GetWindowText($hwnd, $titleSb, $titleSb.Capacity) | Out-Null
    $classSb = New-Object System.Text.StringBuilder 512
    [TWindow]::GetClassName($hwnd, $classSb, $classSb.Capacity) | Out-Null
    $result = @{
      name = if ($proc) { $proc.Name } else { "" }
      pid = if ($proc) { $procId } else { 0 }
      hwnd = if ($hwnd -ne [IntPtr]::Zero) { ('0x{0:X}' -f ([Int64]$hwnd)) } else { "" }
      windowTitle = $titleSb.ToString()
      className = $classSb.ToString()
    }
    Write-Output ("RESULT:" + ($result | ConvertTo-Json -Compress))
  } catch {
    Write-Output "RESULT:{}"
  }
}
`;

/** Arguments for spawning the helper: the program inline, stdin left for requests. */
function winFrontHelperArgs() {
  return [
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    Buffer.from(WIN_FRONT_HELPER_SCRIPT, "utf16le").toString("base64"),
  ];
}

module.exports = { WIN_FRONT_HELPER_SCRIPT, winFrontHelperArgs };
