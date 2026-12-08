"use strict";

// Executable specification for desktop/selection-feedback.js: how Solo's
// "this is mine" press reads the selection and asks the backend about it.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { copyCommand, readSelectedText, postSelection, feedbackStatusText } = require("./selection-feedback");
const { topLevelFunctionSource } = require("./main-source");

function fakeClipboard(initial, copied) {
  const state = { text: initial, cleared: 0 };
  return {
    state,
    clear() { state.text = ""; state.cleared += 1; },
    readText() { return state.text; },
    // What the front app puts there once the keystroke lands.
    land() { state.text = copied; },
  };
}

test("each platform has its own copy keystroke, and others have none", () => {
  assert.match(copyCommand("darwin").args.join(" "), /key code 8 using command down/);
  assert.match(copyCommand("win32").args.join(" "), /SendKeys\('\^c'\)/);
  assert.deepEqual(copyCommand("linux"), { cmd: "xdotool", args: ["key", "--clearmodifiers", "ctrl+c"] });
  assert.equal(copyCommand("freebsd"), null);
});

test("the selection is what the copy puts on the clipboard, which was emptied first", async () => {
  const clipboard = fakeClipboard("old clipboard", "the selected words");
  const out = await readSelectedText({
    platform: "win32",
    clipboard,
    runCommand: async () => { clipboard.land(); return { ok: true }; },
    sleep: async () => {},
  });
  assert.deepEqual(out, { ok: true, text: "the selected words" });
  assert.equal(clipboard.state.cleared, 1);
});

test("a copy that lands late is still read", async () => {
  const clipboard = fakeClipboard("", "late words");
  let polls = 0;
  const out = await readSelectedText({
    platform: "linux",
    clipboard,
    runCommand: async () => ({ ok: true }),
    sleep: async () => { polls += 1; if (polls === 3) clipboard.land(); },
  });
  assert.equal(out.text, "late words");
});

test("nothing selected reads as empty, never as the old clipboard", async () => {
  const clipboard = fakeClipboard("something copied earlier", "");
  const out = await readSelectedText({
    platform: "darwin",
    clipboard,
    runCommand: async () => ({ ok: true }),
    sleep: async () => {},
  });
  assert.deepEqual(out, { ok: true, text: "" });
});

test("a keystroke that could not be sent says why, and a platform without one says so", async () => {
  const clipboard = fakeClipboard("", "");
  const failed = await readSelectedText({
    platform: "darwin",
    clipboard,
    runCommand: async () => ({ ok: false, stderr: "osascript is not allowed to send keystrokes" }),
    sleep: async () => {},
  });
  assert.equal(failed.ok, false);
  assert.match(failed.reason, /not allowed to send keystrokes/);
  const none = await readSelectedText({ platform: "aix", clipboard, runCommand: async () => ({ ok: true }), sleep: async () => {} });
  assert.deepEqual(none, { ok: false, text: "", reason: "unsupported-platform" });
});

test("the selection goes to the backend with the launch token and nothing else", async () => {
  const seen = {};
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      Object.assign(seen, { method: req.method, url: req.url, token: req.headers["x-api-token"], body });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ queued: true, words: 4 }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const answer = await postSelection({
      http,
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      token: "launch-token",
      selection: "Привет, world",
    });
    assert.deepEqual(answer, { queued: true, words: 4 });
    assert.equal(seen.method, "POST");
    assert.equal(seen.url, "/api/voice/feedback");
    assert.equal(seen.token, "launch-token");
    assert.deepEqual(JSON.parse(seen.body), { selection: "Привет, world" });
  } finally {
    server.close();
  }
});

test("a backend error is an error, not a verdict", async () => {
  const server = http.createServer((_req, res) => { res.statusCode = 401; res.end("{}"); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await assert.rejects(
      postSelection({ http, baseUrl: `http://127.0.0.1:${server.address().port}`, token: "x", selection: "a b c" }),
      /backend answered 401/,
    );
  } finally {
    server.close();
  }
});

test("the capsule says what happened in a few words", () => {
  assert.equal(feedbackStatusText({ queued: true, words: 1 }), "Mine: 1 word");
  assert.equal(feedbackStatusText({ queued: true, words: 12 }), "Mine: 12 words");
  assert.equal(feedbackStatusText({ queued: false, reason: "no recent recording holds those words" }), "No Match");
});

// The capsule must be up before the press does anything: the owner sees
// the press acknowledged while the chord is still held, and the selection
// is still in the front app when the copy runs.
test("main.js shows the capsule before the press waits, copies or posts", () => {
  const body = topLevelFunctionSource("markSelectionAsMine");
  assert.ok(body, "markSelectionAsMine not found in main.js");
  const publish = body.indexOf('await publishRecordingStatus("Marking")');
  assert.ok(publish >= 0, 'the press must publish the "Marking" busy status first');
  for (const [step, name] of [
    ["await awaitModifierRelease(", "the modifier wait"],
    ["await readSelectedText(", "the copy"],
    ["await postSelection(", "the backend call"],
  ]) {
    const at = body.indexOf(step);
    assert.ok(at >= 0, `main.js no longer calls ${name}`);
    assert.ok(publish < at, `the status is published before ${name}`);
  }
});
