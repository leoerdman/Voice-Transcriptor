/**
 * Settings → Solo: one switch, what has been learned, and Forget.
 *
 * The voice is the backend's training set (`backend/voice_feedback.py`): the
 * takes the owner marked with the feedback press (select your own words, press
 * the hotkey, many times), the newest few kept. This module is the renderer's whole opinion about that payload —
 * what the lines under the heading say and whether the switch can be pressed —
 * so `main.tsx` writes out a view instead of deciding one.
 */

export interface VoiceStatus {
  /** Solo is on. */
  solo: boolean;
  /** Training takes held. */
  takes: number;
  /** How many takes the cycle keeps (`TRAINING_TAKES` in backend/voice_feedback.py). */
  takesKept: number;
  /** Of those, takes whose embeddings are not worked out yet. */
  pending: number;
  /** Seconds of the owner's voice the processed takes hold. */
  ownerSec: number;
  /** Samples of the owner's voice and of other voices, derived from the takes. */
  anchors: number;
  negatives: number;
}

export interface VoiceView {
  checked: boolean;
  /** The store could not be read: the switch is not pressable. */
  disabled: boolean;
  /** "Learned from N of your takes (X s of your voice), newest 10 kept." */
  learned: string;
  /** The line under the heading, and the topbar button's tooltip. */
  summary: string;
}

export const VOICE_EMPTY: VoiceStatus = { solo: false, takes: 0, takesKept: 0, pending: 0, ownerSec: 0, anchors: 0, negatives: 0 };

function count(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** The payload as this section may trust it. */
export function normalizeVoice(payload: unknown): VoiceStatus {
  if (!payload || typeof payload !== "object") return VOICE_EMPTY;
  const source = payload as Record<string, unknown>;
  return {
    solo: source.solo === true,
    takes: count(source.takes),
    takesKept: count(source.takesKept),
    pending: count(source.pending),
    ownerSec: Math.round(Number(source.ownerSec) > 0 ? Number(source.ownerSec) : 0),
    anchors: count(source.anchors),
    negatives: count(source.negatives),
  };
}

/**
 * `unknown` is how the caller says "the last read failed": an unreachable
 * backend paints as `VOICE_EMPTY`, and "nothing learned" would assert something
 * about a store nobody managed to read.
 */
export function voiceView(status: VoiceStatus, options: { unknown?: boolean } = {}): VoiceView {
  if (options.unknown) {
    return {
      checked: false,
      disabled: true,
      learned: "",
      summary: "Could not read Solo's state.",
    };
  }
  const learned =
    `Learned from ${status.takes} of your takes (${status.ownerSec} s of your voice), newest ${status.takesKept} kept.` +
    (status.pending ? ` ${status.pending} still being processed.` : "");
  if (!status.solo) {
    return { checked: false, disabled: false, learned, summary: "Off. Switch on to keep only your voice." };
  }
  const waiting = status.anchors === 0 ? " Nothing is learned yet, so every voice is kept for now." : "";
  return {
    checked: true,
    disabled: false,
    learned,
    summary:
      "On: only your words are kept in the transcript. Other voices are dropped after " +
      `transcription; the recording keeps every word.${waiting}`,
  };
}
