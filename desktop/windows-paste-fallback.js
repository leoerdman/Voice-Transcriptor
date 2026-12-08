// The Windows paste script.
//
// It is the ONE Windows paste method. Its job: bring the captured target
// to the front, wait for the hotkey chord's own modifiers to come up, then
// inject Ctrl+V with SendInput.
//
// Why SendInput and not ``SendKeys "^v"`` (which both this script and a
// cscript rung used to send): SendKeys turns the character "v" into a
// virtual key with VkKeyScan on the CALLING thread's keyboard layout, and
// a layout without a Latin "v" (Russian, Greek, Hebrew, ...) answers -1.
// SendKeys then falls back to the character code as the key code, and
// 0x76 is VK_F7: the target received Ctrl+F7, nothing was pasted, and the
// script still printed its success line because SendKeys has no failure
// signal. SendInput with VK_CONTROL + VK_V names the physical key, which
// every layout agrees on - Ctrl+V is Ctrl+V on a Russian layout too.
//
// Why the modifier wait lives here: the paste-last hotkey
// (Control+Alt+Shift+V) fires while its own chord is still physically
// down, and the injected V would arrive as Ctrl+Alt+Shift+V. GetAsyncKeyState
// is the instrument Windows has for it, and the poll belongs next to the
// injection it protects (the Electron main process has no cheap way to ask).
//
// The activation rule (DM-04): no window handle, or an activation the OS
// refused, ends the script with ``ERR:activate`` and exit 2 BEFORE any
// keystroke, so a failed activation never types into whatever else is
// foreground (often Transcriptor itself). A target with neither an hwnd
// nor a pid has nothing this script could activate, so there is no script.
//
// The script prints ``MODS:...`` (what the modifier wait saw),
// ``SENT:pwsh-paste`` the instant the keystroke is out, then the verdict.
//
// Pure: returns a string; desktop/windows-paste-fallback.test.js.

const {
  PASTE_ERR_ACTIVATE: ERR_ACTIVATE,
  PASTE_ERR_PREFIX,
  PWSH_PASTE_OK: OK_PWSH_PASTE,
  PWSH_PASTE_SENT,
} = require("./paste-protocol");

/** How long the chord's own modifiers get to come up before pasting anyway. */
const MODIFIER_WAIT_MS = 500;
const ERR_SENDINPUT = `${PASTE_ERR_PREFIX}sendinput`;

// The native half. ``PasteCtrlV`` waits (up to the deadline) for Shift,
// Ctrl, Alt and both Win keys to come up, then posts Ctrl down, V down,
// V up, Ctrl up in ONE SendInput call, so nothing the user types can
// interleave. It throws unless the OS accepted all four events.
const NATIVE_SOURCE = [
  "using System;",
  "using System.Collections.Generic;",
  "using System.Diagnostics;",
  "using System.Runtime.InteropServices;",
  "using System.Threading;",
  "public class W {",
  '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);',
  '  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd);',
  '  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);',
  '  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);',
  '  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);',
  "  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint data, flags, time; public IntPtr extra; }",
  "  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public IntPtr extra; }",
  "  [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }",
  "  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }",
  "  static INPUT Key(int vk, bool up) {",
  "    INPUT i = new INPUT(); i.type = 1;",
  "    i.u.ki.vk = (ushort)vk; i.u.ki.scan = (ushort)MapVirtualKey((uint)vk, 0); i.u.ki.flags = up ? 2u : 0u;",
  "    return i;",
  "  }",
  "  static readonly int[] Mods = { 0x10, 0x11, 0x12, 0x5B, 0x5C };",
  '  static readonly string[] ModNames = { "Shift", "Ctrl", "Alt", "LWin", "RWin" };',
  "  static string Held() {",
  "    List<string> held = new List<string>();",
  "    for (int k = 0; k < Mods.Length; k++) if ((GetAsyncKeyState(Mods[k]) & 0x8000) != 0) held.Add(ModNames[k]);",
  '    return string.Join("+", held.ToArray());',
  "  }",
  "  public static string PasteCtrlV(int waitMs) {",
  "    Stopwatch sw = Stopwatch.StartNew();",
  '    string held = Held();',
  '    while (held.Length > 0 && sw.ElapsedMilliseconds < waitMs) { Thread.Sleep(15); held = Held(); }',
  "    INPUT[] seq = { Key(0x11, false), Key(0x56, false), Key(0x56, true), Key(0x11, true) };",
  "    uint sent = SendInput((uint)seq.Length, seq, Marshal.SizeOf(typeof(INPUT)));",
  '    if (sent != seq.Length) throw new Exception("sent=" + sent + " err=" + Marshal.GetLastWin32Error());',
  '    return "waitedMs=" + sw.ElapsedMilliseconds + " stillHeld=" + (held.Length > 0 ? held : "none");',
  "  }",
  "}",
].join("\n");

/**
 * @param {{hwndHex?: string, pid?: number}} target
 *   ``hwndHex`` — the window handle as hex digits (no 0x); ``pid`` — a
 *   positive integer. The hwnd wins when both are present.
 * @returns {string} the PowerShell command, or "" when there is no window
 *   to activate.
 */
function buildPwshPasteFallbackScript({ hwndHex = "", pid = 0 } = {}) {
  const hex = /^[0-9a-fA-F]{1,16}$/.test(String(hwndHex || "")) ? String(hwndHex) : "";
  const safePid = Number.isSafeInteger(pid) && pid > 0 && pid < 2 ** 31 ? pid : 0;
  if (!hex && !safePid) return "";
  const resolveHandle = hex
    ? `try { $h = [IntPtr]::new([Int64]::Parse('${hex}', [System.Globalization.NumberStyles]::AllowHexSpecifier)) } catch { };`
    : `try { $h = (Get-Process -Id ${safePid} -ErrorAction Stop).MainWindowHandle } catch { };`;
  const refuse = `{ Write-Output "${ERR_ACTIVATE}"; exit 2 }`;
  return (
    `Add-Type @"
${NATIVE_SOURCE}
"@;
` +
    `$h = [IntPtr]::Zero;
` +
    `${resolveHandle}
` +
    `if ($h -eq [IntPtr]::Zero) ${refuse};
` +
    (hex ? `[W]::ShowWindowAsync($h, 5) | Out-Null;
` : "") +
    `if (-not [W]::SetForegroundWindow($h)) ${refuse};
` +
    `Start-Sleep -Milliseconds 120;
` +
    `try { $mods = [W]::PasteCtrlV(${MODIFIER_WAIT_MS}) } catch { Write-Output "${ERR_SENDINPUT}:$($_.Exception.Message)"; exit 3 };
` +
    `Write-Output "MODS:$mods"; Write-Output "${PWSH_PASTE_SENT}"; Write-Output "${OK_PWSH_PASTE}"`
  );
}

module.exports = { ERR_ACTIVATE, ERR_SENDINPUT, MODIFIER_WAIT_MS, buildPwshPasteFallbackScript };
