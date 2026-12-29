"use strict";

// DM-05 (Ultra-Audit 2026-11-20): a hotkey press the main process gave up
// on must not run when the renderer finally gets to it.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");

const {
  RENDERER_TOGGLE_BUDGET_MS,
  RENDERER_TOGGLE_RETURN_MARGIN_MS,
  toggleNotAfter,
  toggleDispatchScript,
} = require("./renderer-toggle");
const { topLevelFunctionSource } = require("./main-source");

function runInFakeRenderer(script, { now, recording = false, onToggle = () => {}, take = null, startBlocked = undefined }) {
  const dispatched = [];
  const window = {
    __transcriptorStartBlocked: startBlocked === undefined ? undefined : () => startBlocked,
    __transcriptorLiveTake: take ? () => take() : undefined,
    __transcriptorLiveStatusSnapshot: () => ({ timerText: "00:01", autoSendEnter: false }),
    __transcriptorRecordingTooShort: () => recording,
    __transcriptorIsRecording: recording,
    __transcriptorCurrentRecordingId: recording ? 3 : 0,
    dispatchEvent: (e) => { dispatched.push(e); onToggle(e); },
  };
  class CustomEvent {
    constructor(type, init) { this.type = type; this.detail = init?.detail; this.cancelable = init?.cancelable; }
    preventDefault() { this.defaultPrevented = this.cancelable; }
  }
  const context = {
    window,
    CustomEvent,
    document: { getElementById: () => ({ checked: true }) },
    Date: { now: () => now },
  };
  const result = vm.runInNewContext(script, context);
  return { result, dispatched };
}

test("a press run in time is dispatched", () => {
  const script = toggleDispatchScript({ allowStart: true, notAfter: 10_000 });
  const { result, dispatched } = runInFakeRenderer(script, { now: 9_000 });
  assert.equal(result.dispatched, true);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, "transcriptor-hotkey-toggle");
});

test("a press the renderer reaches after its deadline does nothing", () => {
  const script = toggleDispatchScript({ allowStart: true, notAfter: 10_000 });
  for (const recording of [false, true]) {
    const { result, dispatched } = runInFakeRenderer(script, { now: 10_001, recording });
    assert.equal(result.expired, true);
    assert.equal(result.dispatched, false);
    assert.equal(dispatched.length, 0, "an expired press must neither start nor stop a recording");
  }
});

test("the deadline leaves the answer time to travel back inside main's budget", () => {
  assert.equal(toggleNotAfter(1_000), 1_000 + RENDERER_TOGGLE_BUDGET_MS - RENDERER_TOGGLE_RETURN_MARGIN_MS);
  assert.ok(RENDERER_TOGGLE_RETURN_MARGIN_MS > 0 && RENDERER_TOGGLE_RETURN_MARGIN_MS < RENDERER_TOGGLE_BUDGET_MS);
});

test("main.js dispatches the press through ./renderer-toggle with the same budget", () => {
  const fn = topLevelFunctionSource("dispatchRendererTogglePress");
  assert.match(fn, /toggleDispatchScript\(\{ allowStart, startDetail, notAfter: toggleNotAfter\(\), startOnly \}\)/);
  assert.match(fn, /RENDERER_TOGGLE_BUDGET_MS/);
});

test("a starting press reports the take it left starting — its own, or one already starting that it joined", () => {
  const press = { mode: "screen", screenSessionId: "screen-20261121-024210-646" };
  const script = toggleDispatchScript({ allowStart: true, startDetail: press, notAfter: 10_000 });
  // Its own: startLive takes the press's id synchronously inside the dispatch.
  let live = { mode: "voice", screenSessionId: "", screenClicks: false };
  const own = runInFakeRenderer(script, {
    now: 9_000,
    take: () => live,
    onToggle: (e) => { live = { mode: e.detail.mode, screenSessionId: e.detail.screenSessionId, screenClicks: true }; },
  });
  // With the take's "record clicks" setting, read by startLive.
  assert.deepEqual({ ...own.result.take }, { ...press, screenClicks: true });
  // Joined (2026-11-21): a take an earlier, timed-out press began is still
  // starting; startLive ignores this press and the take keeps its id.
  const earlier = { mode: "screen", screenSessionId: "screen-20261121-024206-102", screenClicks: false };
  const joined = runInFakeRenderer(script, { now: 9_000, take: () => earlier });
  assert.deepEqual({ ...joined.result.take }, earlier);
  // A stopping press reports no take.
  const stop = runInFakeRenderer(script, { now: 9_000, recording: true, take: () => earlier });
  assert.equal(stop.result.take, undefined);
});

test("main opens the screen session under the take the renderer reports, and the stop ends a session no take owns", () => {
  const toggle = topLevelFunctionSource("toggleRecordingFromShortcut");
  assert.match(toggle, /screenStart = startScreenTake\(screenStartId, pressedAt, take\.screenClicks === true\)/);
  assert.match(toggle, /screenStartId = take\.screenSessionId/);
  assert.doesNotMatch(toggle, /startScreenTake\(startDetail\.screenSessionId/);
  assert.doesNotMatch(toggle, /retireScreenTake\(startDetail\.screenSessionId\)/);
  const { mainSource } = require("./main-source");
  assert.match(mainSource, /screenMode\.finish\(\{ id, discard: p\.discard === true, endsTake: true \}\)/);
});

test("a renderer still closing its take says so instead of swallowing the start", () => {
  const script = toggleDispatchScript({ allowStart: true, notAfter: 10_000 });
  const blocked = runInFakeRenderer(script, { now: 9_000, startBlocked: true });
  assert.equal(blocked.result.startBlocked, true);
  assert.equal(blocked.result.dispatched, false);
  assert.equal(blocked.dispatched.length, 0);
  // Free: the press starts as before.
  const free = runInFakeRenderer(script, { now: 9_000, startBlocked: false });
  assert.equal(free.result.dispatched, true);
  assert.equal(free.result.startBlocked, undefined);
  // A stop is never held back by it.
  const stop = runInFakeRenderer(script, { now: 9_000, recording: true, startBlocked: true });
  assert.equal(stop.result.dispatched, true);
  assert.equal(stop.result.recording, false);
});

test("a queued start only ever starts: it never stops a take it did not start", () => {
  const script = toggleDispatchScript({ allowStart: true, notAfter: 10_000, startOnly: true });
  const running = runInFakeRenderer(script, { now: 9_000, recording: true });
  assert.equal(running.result.dispatched, false);
  assert.equal(running.result.wasRecording, true);
  assert.equal(running.dispatched.length, 0);
  const idle = runInFakeRenderer(script, { now: 9_000 });
  assert.equal(idle.result.dispatched, true);
  assert.equal(idle.result.recording, true);
});

test("adding drawing cancels even a short take's discard and keeps its recording id", () => {
  const startDetail = { mode: "screen", screenSessionId: "screen-20261121-024206-102" };
  const script = toggleDispatchScript({ allowStart: false, startDetail, notAfter: 10000 });
  const { result } = runInFakeRenderer(script, {
    now: 9000, recording: true, onToggle: e => e.preventDefault(), take: () => startDetail,
  });
  assert.equal(result.recordingId, 3);
  assert.equal(result.wasRecording, true);
  assert.equal(result.recording, true);
  assert.equal(result.discarded, false);
  assert.equal(result.take.screenSessionId, startDetail.screenSessionId);
});
