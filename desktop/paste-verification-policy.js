"use strict";

const { RECORDING_STATUS_KIND: K } = require("./recording-status");

// Dispatch prevents retries. On macOS only confirmed text permits auto-send.
function pasteDisposition(paste, platform) {
  if (!paste.ok) return { kind: K.WARN, allowSend: false };
  if (platform !== "darwin" || paste.verified === true) {
    return { text: "Pasted", kind: K.OK, allowSend: true };
  }
  return {
    text: paste.attachment ? "Check attachment" : "Check paste · ⌘V if missing",
    kind: K.WARN,
    allowSend: false,
  };
}

function pasteVerificationKey(target = {}) {
  const bundleId = String(target.bundleId || "").trim().toLowerCase();
  if (bundleId) return bundleId;
  return String(target.appName || "").trim().toLowerCase();
}


// ── Cost of the reads, measured rather than assumed ───────────────────
//
// AppleScript has no sub-second clock that does not cost a
// `do shell script`, so the script marks the edges of each read with
// `log`, which osascript flushes to stderr line by line as they happen.
// The parent timestamps their arrival (runCommand's onStreamLine) and
// this function turns those timestamps into per-read durations for the
// paste trace — the evidence for whether the 0.25 s bound is being hit.
// The marker itself comes from ./paste-protocol, the one place the
// script that emits it and every parser that reads it agree on.
const { AX_TRACE_LINE_RE: AX_TRACE_LINE } = require("./paste-protocol");

/**
 * @param {Array<{line: string, ms: number}>} events lines with their
 *   arrival time, in order, relative to the osascript spawn.
 * @returns {{reads: Array, totalMs: number, unfinished: boolean}}
 *   `reads` carries one entry per read, `ms: -1` marking a read that
 *   began and never reported an end — the signature of an osascript
 *   killed mid-read, which is exactly the case the bound is for.
 */
function summarizeAxReadTrace(events = []) {
  // Reads are placed in the order they BEGAN, not the order they ended, and
  // an unfinished read keeps its slot. They used to be appended as they
  // closed with the unfinished ones tacked on at the end, so a trace read
  // top-to-bottom told the wrong story about which read was still running
  // when osascript was killed — the one question the array exists to answer.
  const open = new Map(); // label -> index into `reads`
  const reads = [];
  for (const event of Array.isArray(events) ? events : []) {
    const match = AX_TRACE_LINE.exec(String((event && event.line) || "").trim());
    if (!match) continue;
    const [, label, edge] = match;
    const at = Number((event && event.ms) || 0);
    if (edge === "begin") {
      open.set(label, reads.push({ label, ms: -1, startedAt: at }) - 1);
      continue;
    }
    if (!open.has(label)) continue;
    const slot = reads[open.get(label)];
    // Resolution is bounded by CHUNK arrival, not by line arrival: two
    // markers flushed into one pipe read carry the same timestamp, so a
    // read faster than the pipe reports 0 rather than a smaller number.
    // That is a floor on what can be measured from outside the process,
    // not a lost measurement — and 0 is the honest answer for "shorter
    // than one chunk".
    slot.ms = Math.max(0, at - slot.startedAt);
    open.delete(label);
  }
  for (const read of reads) delete read.startedAt;
  return {
    reads,
    totalMs: reads.reduce((sum, read) => sum + Math.max(0, read.ms), 0),
    unfinished: reads.some((read) => read.ms < 0),
  };
}

module.exports = {
  pasteDisposition,
  pasteVerificationKey,
  summarizeAxReadTrace,
};
