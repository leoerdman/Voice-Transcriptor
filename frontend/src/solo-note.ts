/**
 * What Solo did to the take that just stopped, said once under the pane.
 *
 * Solo transcribes the take whole and drops the other voices afterwards, so
 * the transcript is shorter than what the provider heard and the owner is
 * told by how much. The verdict is the backend's (`stats.solo` of the
 * `final` envelope); this module is the only place that words it.
 *
 * Two rules:
 *   1. A take Solo could not judge says so. The transcript then holds every
 *      voice, and hiding that would break the promise Solo makes.
 *   2. Nothing removed, nothing drawn: no permanent chrome over a take that
 *      went fine.
 */

export interface SoloOutcome {
  /** Words of other voices the backend dropped from the transcript. */
  removedWords: number;
  /** Words dropped because two people spoke at once, the owner's included. */
  overlapWords: number;
  /** The overlap detector could not run: the take was judged, overlap kept. */
  overlapFailed: boolean;
  /** The backend could not tell the voices apart: nothing was dropped. */
  failed: boolean;
  /** Solo was on with no voice learned yet: every word but the overlapped ones was kept. */
  unlearned: boolean;
}

/** ``stats.solo`` as the `final` envelope carries it, or `undefined` without one. */
export function parseSoloOutcome(stats: unknown): SoloOutcome | undefined {
  if (!stats || typeof stats !== "object") return undefined;
  const solo = (stats as Record<string, unknown>).solo;
  if (!solo || typeof solo !== "object") return undefined;
  const raw = solo as Record<string, unknown>;
  return {
    removedWords: count(raw.removedWords),
    overlapWords: count(raw.overlapWords),
    overlapFailed: raw.overlapFailed === true,
    failed: raw.failed === true,
    unlearned: raw.unlearned === true,
  };
}

function count(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function words(n: number): string {
  return `${n} ${n === 1 ? "word" : "words"}`;
}

/**
 * The line to draw. `soloWasOn` is the renderer's own knowledge that Solo was
 * on at stop: a transcript that arrived with no verdict (a re-decode of the
 * saved audio, say) was never filtered and must not read as if it was.
 * `hotkey` is the feedback shortcut as drawn on the keycaps.
 */
export function soloNoteText(
  outcome: SoloOutcome | undefined,
  soloWasOn: boolean,
  hotkey: string,
): string {
  if (!outcome) {
    return soloWasOn ? SOLO_UNJUDGED : "";
  }
  if (outcome.failed) return SOLO_UNJUDGED;
  if (outcome.unlearned) {
    const overlap = outcome.overlapWords > 0 ? ` ${words(outcome.overlapWords)} spoken over each other were removed.` : "";
    return (
      "Solo has not learned your voice yet, so the transcript keeps every voice." +
      `${overlap} Select your own words and press ${hotkey}; Solo learns your voice over many presses.`
    );
  }
  const parts: string[] = [];
  if (outcome.removedWords > 0) parts.push(`${words(outcome.removedWords)} of other voices`);
  if (outcome.overlapWords > 0) parts.push(`${words(outcome.overlapWords)} spoken over each other`);
  const removed = parts.length ? `Solo removed ${parts.join(" and ")}.` : "";
  const unchecked = outcome.overlapFailed ? "Solo could not check this take for people speaking at once." : "";
  return [removed, unchecked].filter(Boolean).join(" ");
}

const SOLO_UNJUDGED =
  "Solo could not tell the voices apart on this take, so the transcript keeps every voice. " +
  "Your recording is safe in History.";
