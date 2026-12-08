"use strict";

// Executable specification for desktop/paste-result.js — the SSOT
// "did this paste actually succeed, and can the clipboard be trusted"
// decision every method branch in tryPasteToFocusedField (desktop/main.js)
// goes through. Run: node --test desktop/  (or npm test in desktop/).
const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  MAC_VERIFICATION,
  macVerificationOf,
  lastLineOf,
  pasteSentReceipt,
  parseWinSendInputOutcome,
  isLinuxPasteSuccess,
  parseMacPasteOutcome,
  evaluatePasteOutcome,
} = require("./paste-result");

const winOut = (stdout, extra = {}) => evaluatePasteOutcome({ method: "win_sendinput", ok: true, stdout, ...extra });

test("win_sendinput: requires BOTH a zero exit code AND the OK:pwsh-paste verdict", () => {
  assert.equal(winOut("OK:pwsh-paste").success, true);
  assert.equal(winOut("OK:pwsh-paste").verified, false);
  assert.equal(winOut("").success, false, "a script that printed nothing did not paste");
  assert.equal(winOut("OK:pwsh-paste", { ok: false }).success, false);
  assert.equal(winOut("\r\nOK:pwsh-paste\r\n").success, true, "surrounding whitespace is tolerated");
});

test("windows: the verdict is the last line, as on macOS - a marker inside other text is not an OK", () => {
  assert.equal(winOut("SendKeys failed: NOT OK: target gone").success, false);
  assert.equal(winOut("OK:pwsh-paste\r\nERR:activate").success, false);
  assert.equal(winOut("SENT:pwsh-paste\r\nERR:sendinput:sent=0 err=5").success, false, "the script's own ERR outranks its receipt");
  assert.equal(winOut("MODS:waitedMs=4 stillHeld=none\r\nSENT:pwsh-paste\r\nOK:pwsh-paste\r\n").success, true);
});

test("win_sendinput: a receipt after a wall-clock kill counts as pasted-but-unverified", () => {
  const r = parseWinSendInputOutcome({ ok: false, stdout: "MODS:waitedMs=4 stillHeld=none\r\nSENT:pwsh-paste", stderr: "\nTimed out" });
  assert.equal(r.success, true, "retrying here would paste a second time");
  assert.equal(r.sent, true);
  assert.equal(r.verified, false, "nothing verified it - the clipboard must not be restored");
  assert.equal(r.reason, "SENT:pwsh-paste");
});

test("win_sendinput: a completed paste reports the receipt it saw and the OK verdict", () => {
  const r = parseWinSendInputOutcome({ ok: true, stdout: "SENT:pwsh-paste\r\nOK:pwsh-paste\r\n", stderr: "" });
  assert.equal(r.success, true);
  assert.equal(r.sent, true);
  assert.equal(r.reason, "OK:pwsh-paste", "the verdict is the last line, not the receipt");
});

test("win_sendinput: a refusal before the keystroke is a plain failure with its reason", () => {
  const r = parseWinSendInputOutcome({ ok: false, stdout: "ERR:activate", stderr: "" });
  assert.equal(r.success, false);
  assert.equal(r.sent, false);
  assert.equal(r.reason, "ERR:activate");
});


test("linux: exit code is the only signal (no protocol string)", () => {
  assert.equal(isLinuxPasteSuccess({ ok: true }), true);
  assert.equal(isLinuxPasteSuccess({ ok: false }), false);
});

test("mac: !ok with no receipt is a failure regardless of stdout content", () => {
  const r = parseMacPasteOutcome({ ok: false, stdout: "OK:menu-paste-primary:verified" });
  assert.equal(r.success, false);
  assert.equal(r.verified, false);
  assert.equal(r.sent, false);
});

test("mac: a SENT receipt after a wall-clock kill counts as pasted-but-unverified", () => {
  // The per-attempt bound killed osascript while the AX verification
  // read was still running — AFTER the keystroke was delivered. Retrying
  // here would paste the transcript a second time.
  const r = parseMacPasteOutcome({
    ok: false,
    stdout: "",
    stderr: "SENT:robust-paste\nTimed out",
  });
  assert.equal(r.success, true, "the paste did land; the ladder must stop");
  assert.equal(r.verified, false, "nothing verified it, so the clipboard keeps the transcript");
  assert.equal(r.sent, true);
  assert.equal(r.reason, "SENT:robust-paste");
});

test("mac: a receipt does NOT override the script's own ERR verdict", () => {
  const r = parseMacPasteOutcome({
    ok: true,
    stdout: "ERR:no-focus",
    stderr: "SENT:robust-paste",
  });
  assert.equal(r.success, false);
  assert.equal(r.sent, false);
});

test("mac: the receipt on stderr does not shadow a complete OK result", () => {
  const r = parseMacPasteOutcome({
    ok: true,
    stdout: "OK:robust-paste:verified",
    stderr: "SENT:robust-paste",
  });
  assert.equal(r.success, true);
  assert.equal(r.verified, true);
  assert.equal(r.sent, true);
});

test("mac: the verdict is the LAST line, so a receipt printed to stdout cannot hide it", () => {
  const r = parseMacPasteOutcome({ ok: true, stdout: "SENT:robust-paste\nOK:robust-paste:verified" });
  assert.equal(r.success, true);
  assert.equal(r.verified, true);
});

test("pasteSentReceipt only matches a marker at the start of a line", () => {
  assert.equal(pasteSentReceipt({ stderr: "SENT:menu-paste-primary\n" }), "SENT:menu-paste-primary");
  assert.equal(pasteSentReceipt({ stdout: "line\nSENT:robust-paste" }), "SENT:robust-paste");
  // A target app's own error text mentioning the word must not be read
  // as our receipt.
  assert.equal(pasteSentReceipt({ stderr: 'error: nothing was SENT:anything' }), "");
  assert.equal(pasteSentReceipt({}), "");
});

test("lastLineOf ignores blank lines and trailing newlines", () => {
  assert.equal(lastLineOf("a\n\nb\n\n"), "b");
  assert.equal(lastLineOf(""), "");
  assert.equal(lastLineOf(null), "");
});

test("mac: OK: prefix required for success", () => {
  assert.equal(parseMacPasteOutcome({ ok: true, stdout: "ERR:no-process" }).success, false);
  assert.equal(parseMacPasteOutcome({ ok: true, stdout: "" }).success, false);
  assert.equal(parseMacPasteOutcome({ ok: true, stdout: "OK:robust-paste" }).success, true);
});

test("mac: :verified suffix sets verified=true", () => {
  const r = parseMacPasteOutcome({ ok: true, stdout: "OK:menu-paste-primary:verified" });
  assert.equal(r.success, true);
  assert.equal(r.verified, true);
});

test("mac: :unverified suffix sets verified=false without failing", () => {
  const r = parseMacPasteOutcome({ ok: true, stdout: "OK:menu-paste-primary:unverified" });
  assert.equal(r.success, true);
  assert.equal(r.verified, false);
});

test("mac: :unverified must not be matched by a naive endsWith('verified') check", () => {
  // Regression guard: "unverified" ends with the substring "verified",
  // so a careless `out.endsWith("verified")` check would call this
  // verified. The real rule requires the colon immediately before it.
  assert.equal(parseMacPasteOutcome({ ok: true, stdout: "OK:robust-paste:unverified" }).verified, false);
});

test("mac: activation tag before the verification suffix is handled", () => {
  const r = parseMacPasteOutcome({ ok: true, stdout: "OK:robust-paste+activated:verified" });
  assert.equal(r.success, true);
  assert.equal(r.verified, true);
});

test("mac: bare OK with no suffix at all (secondary menu-paste fallback) is success, unverified", () => {
  const r = parseMacPasteOutcome({ ok: true, stdout: "OK:menu-paste" });
  assert.equal(r.success, true);
  assert.equal(r.verified, false);
});

test("mac: a paste run with verification switched off is a success, unverified", () => {
  // Hotfix A3: when desktop/paste-verification-policy.js has switched an
  // app off, desktop/paste-script.js emits a script with no accessibility
  // read in it, so the primary path returns the SUFFIX-LESS form. The
  // parser must read that exactly as it reads the secondary fallback: the
  // paste happened, nothing verified it, so the clipboard keeps the
  // transcript.
  for (const stdout of ["OK:menu-paste-primary", "OK:menu-paste-primary+activated", "OK:robust-paste+activated"]) {
    const r = parseMacPasteOutcome({ ok: true, stdout });
    assert.equal(r.success, true, `${stdout} is a successful paste`);
    assert.equal(r.verified, false, `${stdout} verifies nothing`);
    assert.equal(r.reason, stdout);
  }
  const dispatched = evaluatePasteOutcome({ method: "robust_paste", ok: true, stdout: "OK:menu-paste-primary\n" });
  assert.equal(dispatched.success, true);
  assert.equal(dispatched.verified, false);
});

test("mac: every ERR: the scripts emit is a failure, not a crash", () => {
  // The markers listed here are the ones desktop/paste-script.js actually
  // prints. The example used to be "ERR:secure-field", which no script has
  // ever emitted — a test can only describe the protocol if it quotes the
  // protocol.
  for (const marker of ["ERR:no-accessibility", "ERR:no-process", "ERR:no-focus", "ERR:menu-paste:boom"]) {
    assert.equal(parseMacPasteOutcome({ ok: true, stdout: marker }).success, false, marker);
  }
  // ...and an unknown ERR: is still a failure rather than a parse crash.
  assert.equal(parseMacPasteOutcome({ ok: true, stdout: "ERR:something-new" }).success, false);
});

test("evaluatePasteOutcome dispatches win_sendinput", () => {
  assert.equal(evaluatePasteOutcome({ method: "win_sendinput", ok: true, stdout: "OK:pwsh-paste" }).success, true);
  assert.equal(evaluatePasteOutcome({ method: "win_sendinput", ok: true, stdout: "ERR:activate" }).success, false);
});

test("evaluatePasteOutcome dispatches each linux method by ok alone", () => {
  for (const method of ["wtype", "xdotool", "ydotool"]) {
    assert.equal(evaluatePasteOutcome({ method, ok: true, stdout: "" }).success, true);
    assert.equal(evaluatePasteOutcome({ method, ok: false, stdout: "" }).success, false);
  }
});

test("evaluatePasteOutcome dispatches mac methods through parseMacPasteOutcome", () => {
  const r = evaluatePasteOutcome({ method: "robust_paste", ok: true, stdout: "OK:robust-paste:verified" });
  assert.deepEqual(r, {
    success: true,
    verified: true,
    verification: MAC_VERIFICATION.VERIFIED,
    sent: false,
    reason: "OK:robust-paste:verified",
  });
  const r2 = evaluatePasteOutcome({ method: "menu-paste-primary", ok: true, stdout: "OK:menu-paste-primary:unverified" });
  assert.equal(r2.success, true);
  assert.equal(r2.verified, false);
  const r3 = evaluatePasteOutcome({ method: "menu-paste", ok: true, stdout: "OK:menu-paste" });
  assert.equal(r3.success, true);
  assert.equal(r3.verified, false);
});

test("mac: :unreadable and :unverified are different facts, not one", () => {
  // ":unreadable" — a read returned nothing at all — says this target
  // exposes no inspectable value, and is what may switch verification
  // off for it. ":unverified" — the reads landed, the growth did not
  // match — is inconclusive. Collapsing the two is what let a merely
  // slow target be treated like a mute one, which (while the after-read
  // was taken before the paste landed) meant EVERY app.
  const unreadable = parseMacPasteOutcome({ ok: true, stdout: "OK:robust-paste:unreadable" });
  assert.equal(unreadable.success, true, "an unverifiable paste is not a failed one");
  assert.equal(unreadable.verified, false);
  assert.equal(unreadable.verification, MAC_VERIFICATION.UNREADABLE);

  const inconclusive = parseMacPasteOutcome({ ok: true, stdout: "OK:robust-paste:unverified" });
  assert.equal(inconclusive.success, true);
  assert.equal(inconclusive.verified, false);
  assert.equal(inconclusive.verification, MAC_VERIFICATION.UNVERIFIED);

  // A script that carried no reads at all reports neither.
  assert.equal(
    parseMacPasteOutcome({ ok: true, stdout: "OK:robust-paste+activated" }).verification,
    MAC_VERIFICATION.NONE,
  );
  assert.equal(macVerificationOf("OK:robust-paste+activated:verified"), MAC_VERIFICATION.VERIFIED);
  assert.equal(macVerificationOf(""), MAC_VERIFICATION.NONE);
});

test("evaluatePasteOutcome falls back to ok-only for an unknown method", () => {
  assert.equal(evaluatePasteOutcome({ method: "something-new", ok: true, stdout: "garbage" }).success, true);
  assert.equal(evaluatePasteOutcome({ method: "something-new", ok: false, stdout: "" }).success, false);
});

test("the paste protocol markers are defined once and shared by every reader", () => {
  // Renaming a marker in the script used to leave every test green while
  // the production parse went blind.
  const protocol = require("./paste-protocol");
  const script = require("./paste-script");
  assert.equal(script.PASTE_SENT_PREFIX, protocol.PASTE_SENT_PREFIX);
  assert.equal(script.AX_TRACE_PREFIX, protocol.AX_TRACE_PREFIX);

  const fs = require("node:fs");
  const path = require("node:path");
  // Comments may name a marker; code may not re-declare one.
  const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  for (const file of ["main.js", "paste-result.js", "paste-script.js", "paste-verification-policy.js"]) {
    const source = stripComments(fs.readFileSync(path.join(__dirname, file), "utf8"));
    const literals = source.match(/["'`]AXT:|["'`]SENT:/g) || [];
    assert.deepEqual(
      literals,
      [],
      `${file} must take the markers from ./paste-protocol, not retype them`,
    );
  }
});

// DX-26: the Windows scripts print their markers from ./paste-protocol,
// the same constants this parser reads — renaming a method there moves
// the printer and the reader together.
test("the markers the Windows script prints are the ones the parser accepts", () => {
  const { PWSH_PASTE_SENT, PWSH_PASTE_OK } = require("./paste-protocol");
  const { buildPwshPasteFallbackScript } = require("./windows-paste-fallback");
  const script = buildPwshPasteFallbackScript({ hwndHex: "1A2B" });
  const printed = [...script.matchAll(/Write-Output "((?:OK|SENT):[^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(printed, [PWSH_PASTE_SENT, PWSH_PASTE_OK], "the receipt, then the verdict");
  assert.equal(pasteSentReceipt({ stdout: `${PWSH_PASTE_SENT}\r\n` }), PWSH_PASTE_SENT);
  assert.equal(winOut(`${PWSH_PASTE_SENT}\r\n${PWSH_PASTE_OK}\r\n`).success, true);
  const mainSource = require("node:fs").readFileSync(require("node:path").join(__dirname, "main.js"), "utf8");
  assert.doesNotMatch(mainSource, /"OK:(vbs|pwsh)-paste"|"ERR:activate"/, "main.js types no marker literal");
});
