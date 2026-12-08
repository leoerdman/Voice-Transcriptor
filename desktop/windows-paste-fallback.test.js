"use strict";

// DM-04 (Ultra-Audit 2026-11-20): the PowerShell paste fallback must not
// send Ctrl+V unless the target window was actually brought forward.

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  ERR_ACTIVATE,
  ERR_SENDINPUT,
  MODIFIER_WAIT_MS,
  buildPwshPasteFallbackScript,
} = require("./windows-paste-fallback");
const { topLevelFunctionSource } = require("./main-source");

function assertActivationGatesKeystroke(script) {
  const sendAt = script.indexOf("PasteCtrlV(");
  assert.ok(sendAt > 0, "the script sends the keystroke");
  // The first PasteCtrlV( is the C# definition; the call is the last one.
  const callAt = script.lastIndexOf("PasteCtrlV(");
  assert.ok(callAt > script.indexOf("SetForegroundWindow($h)"), "activation is before the keystroke");
  const head = script.slice(0, callAt);
  assert.match(head, /if \(-not \[W\]::SetForegroundWindow\(\$h\)\) \{ Write-Output "ERR:activate"; exit 2 \}/);
  assert.match(head, /if \(\$h -eq \[IntPtr\]::Zero\) \{ Write-Output "ERR:activate"; exit 2 \}/);
  assert.doesNotMatch(head, /SetForegroundWindow\([^)]*\) \| Out-Null/, "the activation result must not be discarded");
}

test("an hwnd target: the keystroke is sent only after a confirmed activation", () => {
  const script = buildPwshPasteFallbackScript({ hwndHex: "1a2B", pid: 77 });
  assertActivationGatesKeystroke(script);
  assert.match(script, /Parse\('1a2B'/);
  assert.doesNotMatch(script, /Get-Process/);
});

test("a pid target: the keystroke is sent only after a confirmed activation", () => {
  const script = buildPwshPasteFallbackScript({ pid: 4242 });
  assertActivationGatesKeystroke(script);
  assert.match(script, /Get-Process -Id 4242 /);
});

test("no window to activate means no script, and nothing hostile is interpolated", () => {
  assert.equal(buildPwshPasteFallbackScript({}), "");
  assert.equal(buildPwshPasteFallbackScript({ hwndHex: "zz'; rm", pid: -1 }), "");
  assert.equal(buildPwshPasteFallbackScript({ pid: 1.5 }), "");
  assert.equal(ERR_ACTIVATE, "ERR:activate");
});

test("main.js builds the fallback through ./windows-paste-fallback", () => {
  const ladder = topLevelFunctionSource("pasteFromClipboard") || topLevelFunctionSource("runPasteLadder");
  assert.match(ladder, /buildPwshPasteFallbackScript\(/);
  assert.doesNotMatch(ladder, /SetForegroundWindow\(\$h\) \| Out-Null/);
  assert.doesNotMatch(ladder, /SetForegroundWindow\(\$p\.MainWindowHandle\) \| Out-Null/);
});

// The paste that never landed (2026-12): SendKeys.SendWait("^{v}") resolves
// the character "v" with VkKeyScan on the calling thread's layout. A
// Russian layout has no Latin "v", VkKeyScan answers -1, and SendKeys falls
// back to the character code 0x76, which is VK_F7. The target received
// Ctrl+F7 while the script printed its success line.
test("the keystroke is SendInput by virtual-key code, never a layout-resolved SendKeys", () => {
  const script = buildPwshPasteFallbackScript({ hwndHex: "1a2B" });
  assert.doesNotMatch(script, /SendKeys|SendWait|System\.Windows\.Forms/, "no layout-dependent key synthesis");
  assert.doesNotMatch(script, /VkKeyScan/);
  assert.match(script, /SendInput\(\(uint\)seq\.Length, seq, Marshal\.SizeOf\(typeof\(INPUT\)\)\)/);
  // Ctrl down, V down, V up, Ctrl up - VK_CONTROL 0x11, VK_V 0x56 - in ONE
  // call, so nothing the user types can interleave.
  assert.match(script, /seq = \{ Key\(0x11, false\), Key\(0x56, false\), Key\(0x56, true\), Key\(0x11, true\) \}/);
  // A partial injection is an error, not a success line.
  assert.match(script, /if \(sent != seq\.Length\) throw/);
  assert.ok(script.includes(`${ERR_SENDINPUT}:`));
  assert.equal(ERR_SENDINPUT, "ERR:sendinput");
});

test("the chord's own modifiers are waited out with GetAsyncKeyState before the keystroke", () => {
  const script = buildPwshPasteFallbackScript({ hwndHex: "1a2B" });
  for (const vk of ["0x10", "0x11", "0x12", "0x5B", "0x5C"]) {
    assert.ok(script.includes(vk), `polls virtual key ${vk}`);
  }
  assert.match(script, /GetAsyncKeyState\(Mods\[k\]\) & 0x8000/);
  const wait = script.indexOf("while (held.Length > 0 && sw.ElapsedMilliseconds < waitMs)");
  const send = script.indexOf("SendInput((uint)seq.Length");
  assert.ok(wait > 0 && wait < send, "the wait precedes the injection");
  assert.ok(script.includes(`PasteCtrlV(${MODIFIER_WAIT_MS})`), "the call passes the shared deadline");
  assert.ok(MODIFIER_WAIT_MS >= 300 && MODIFIER_WAIT_MS <= 1000, "long enough for a chord to come up, short enough to paste anyway");
});

test("the script reports what the modifier wait saw, then the receipt, then the verdict", () => {
  const script = buildPwshPasteFallbackScript({ pid: 4242 });
  const order = ['Write-Output "MODS:', 'Write-Output "SENT:pwsh-paste"', 'Write-Output "OK:pwsh-paste"'].map((m) => script.lastIndexOf(m));
  assert.ok(order[0] > 0 && order[0] < order[1] && order[1] < order[2], JSON.stringify(order));
});

test("main.js has ONE Windows paste method: no cscript/VBS rung, no SendKeys, and a failed attempt is traced", () => {
  const ladder = topLevelFunctionSource("pasteFromClipboard");
  const win = ladder
    .slice(ladder.indexOf('process.platform === "win32"'), ladder.indexOf('process.platform === "linux"'))
    .replace(/^\s*\/\/.*$/gm, "");
  assert.ok(win.length > 0);
  assert.doesNotMatch(win, /cscript|\.vbs|SendKeys|AppActivate/i);
  assert.equal((win.match(/runCommand\(/g) || []).length, 1, "one child per attempt");
  // The script's own words and stderr reach the trace - the missing reason
  // was why this bug survived in the log.
  assert.match(win, /traceStep\(trace, "method_end"[\s\S]*stdout: compactLogText\(run\.stdout[\s\S]*stderr: compactLogText\(run\.stderr/);
});
