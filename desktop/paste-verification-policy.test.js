"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  pasteDisposition,
  pasteVerificationKey,
  summarizeAxReadTrace,
} = require("./paste-verification-policy");

test("the key prefers a bundle id and falls back to the app name", () => {
  assert.equal(pasteVerificationKey({ bundleId: "com.anthropic.claudefordesktop" }), "com.anthropic.claudefordesktop");
  assert.equal(pasteVerificationKey({ bundleId: "  Com.Example.APP ", appName: "Other" }), "com.example.app");
  assert.equal(pasteVerificationKey({ appName: "Claude" }), "claude");
  assert.equal(pasteVerificationKey({ appName: "  " }), "");
  assert.equal(pasteVerificationKey(), "");
});

test("unconfirmed macOS dispatch never authorizes sending", () => {
  const { RECORDING_STATUS_KIND: K } = require("./recording-status");
  for (const result of [{ ok: false }, { ok: true }, { ok: true, verified: false }, { ok: true, attachment: true }]) {
    const delivery = pasteDisposition(result, "darwin");
    assert.equal(delivery.kind, K.WARN);
    assert.equal(delivery.allowSend, false);
  }
  assert.equal(pasteDisposition({ ok: true, verified: true }, "darwin").allowSend, true);
  assert.equal(pasteDisposition({ ok: true }, "win32").allowSend, true);
});

// ── AX read timings ───────────────────────────────────────────────────

test("read timings come from the arrival times of the script markers", () => {
  const summary = summarizeAxReadTrace([
    { line: "AXT:before:begin", ms: 120 },
    { line: "AXT:before:end", ms: 371 },
    { line: "AXT:after:begin", ms: 402 },
    { line: "AXT:after:end", ms: 410 },
  ]);
  assert.deepEqual(summary.reads, [
    { label: "before", ms: 251 },
    { label: "after", ms: 8 },
  ]);
  assert.equal(summary.totalMs, 259);
  assert.equal(summary.unfinished, false);
});

test("a read that began and never ended is reported, not silently dropped", () => {
  // osascript killed by the parent wall-clock bound while the read was
  // still running — the one case where the cost is unbounded.
  const summary = summarizeAxReadTrace([
    { line: "AXT:before:begin", ms: 100 },
    { line: "AXT:before:end", ms: 140 },
    { line: "AXT:after:begin", ms: 200 },
  ]);
  assert.deepEqual(summary.reads, [
    { label: "before", ms: 40 },
    { label: "after", ms: -1 },
  ]);
  assert.equal(summary.totalMs, 40, "an unfinished read contributes no time it cannot know");
  assert.equal(summary.unfinished, true);
});

test("unrelated output and stray ends are ignored", () => {
  const summary = summarizeAxReadTrace([
    { line: "OK:menu-paste-primary", ms: 5 },
    { line: "AXT:after:end", ms: 6 },
    { line: "AXT:before:begin", ms: 10 },
    { line: "AXT:before:end", ms: 12 },
    { line: "", ms: 13 },
  ]);
  assert.deepEqual(summary.reads, [{ label: "before", ms: 2 }]);
  assert.equal(summarizeAxReadTrace().reads.length, 0);
  assert.equal(summarizeAxReadTrace(null).totalMs, 0);
});

test("the AX trace keeps chronological order, unfinished reads included", () => {
  // Reads used to be appended as they CLOSED, with the unfinished ones
  // tacked on at the end — so a trace read top-to-bottom said the wrong
  // read was the one still running when osascript was killed, which is the
  // single question the array exists to answer.
  const summary = summarizeAxReadTrace([
    { line: "AXT:before:begin", ms: 10 },
    { line: "AXT:before:end", ms: 30 },
    { line: "AXT:focus:begin", ms: 40 },   // never ends — killed mid-read
    { line: "AXT:after:begin", ms: 45 },
    { line: "AXT:after:end", ms: 60 },
  ]);
  assert.deepEqual(summary.reads.map((r) => r.label), ["before", "focus", "after"]);
  assert.deepEqual(summary.reads.map((r) => r.ms), [20, -1, 15]);
  assert.equal(summary.unfinished, true);
  assert.equal(summary.totalMs, 35);
  // No bookkeeping field leaks into the trace payload.
  for (const read of summary.reads) assert.deepEqual(Object.keys(read).sort(), ["label", "ms"]);
});

test("two markers in one pipe chunk report 0, not a negative or a guess", () => {
  const summary = summarizeAxReadTrace([
    { line: "AXT:before:begin", ms: 12 },
    { line: "AXT:before:end", ms: 12 },
  ]);
  assert.deepEqual(summary.reads, [{ label: "before", ms: 0 }]);
  assert.equal(summary.unfinished, false);
});

test("main.js actually supplies the bundle id the key prefers", () => {
  // pasteVerificationKey has always preferred bundleId, and main.js never
  // passed one — `grep -c bundleId desktop/main.js` was 0. The promise that
  // "a renamed app cannot inherit another app's verdict" was therefore not
  // kept: the key was the display name, so two apps called "Notes" shared
  // one verdict and a rename lost it.
  const fs = require("node:fs");
  const path = require("node:path");
  const source = fs.readFileSync(path.join(__dirname, "main.js"), "utf8");

  // Read in the same Apple Event as the name and the pid — no extra
  // round trip on the capture path — and guarded, because a faceless
  // process may not have one.
  assert.match(source, /set b to bundle identifier of p/);
  assert.match(source, /bundleId: String\(bundleId \|\| ""\)\.trim\(\)/);
  // Carried on the captured target...
  assert.match(source, /bundleId: String\(src\.bundleId \|\| ""\)\.trim\(\)/);
  assert.match(source, /bundleId: front\?\.bundleId/);
  // ...and handed to the key, ahead of the display name.
  assert.match(
    source,
    /pasteVerificationKey\(\{\s*\n\s*bundleId: effectiveTarget\.bundleId \|\| frontBefore\.bundleId \|\| "",/,
  );
});

test("a missing bundle id still keys on the display name", () => {
  // Windows and Linux have no bundle id at all, and a faceless macOS
  // process may not have one either. The key must not become empty.
  assert.equal(pasteVerificationKey({ bundleId: "", appName: "Sublime Text" }), "sublime text");
  assert.equal(pasteVerificationKey({ appName: "Sublime Text" }), "sublime text");
  // ...and two apps with the same name are only separated when the id is there.
  assert.notEqual(
    pasteVerificationKey({ bundleId: "com.a.notes", appName: "Notes" }),
    pasteVerificationKey({ bundleId: "com.b.notes", appName: "Notes" }),
  );
});
