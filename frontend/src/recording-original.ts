/**
 * The recording viewer's "Original" view: every word of a live take, the ones
 * Solo dropped included (docs/SOLO.md 7.5).
 *
 * The backend's `GET /api/recordings/<name>/words` is the source: the words
 * with Solo's verdict per word, the indices the owner marked as theirs, and the
 * training take those marks live in. This module is the renderer's whole
 * opinion about that payload, so `main.tsx` only paints what it returns.
 */

export interface OriginalWords {
  words: { word: string; verdict: string }[];
  /** Indices (into `words`) of the words a training take marks as the owner's. */
  marked: number[];
  /** The training take holding this recording's marks; null when there is none. */
  trainingId: string | null;
}

export interface OriginalWordView {
  text: string;
  /** Solo dropped the word from the transcript. */
  dropped: boolean;
  /** Why it was dropped; empty when it was not (the hover text). */
  reason: string;
  marked: boolean;
}

const DROP_REASONS: Record<string, string> = {
  other: "Solo dropped this: another voice",
  overlap: "Solo dropped this: two people spoke at once",
};

/** The payload as the view may trust it; null when it holds no words. */
export function normalizeOriginal(payload: unknown): OriginalWords | null {
  if (!payload || typeof payload !== "object") return null;
  const source = payload as Record<string, unknown>;
  if (!Array.isArray(source.words) || source.words.length === 0) return null;
  const words = source.words.map((w) => {
    const item = (w && typeof w === "object" ? w : {}) as Record<string, unknown>;
    return { word: String(item.word ?? ""), verdict: typeof item.verdict === "string" ? item.verdict : "" };
  });
  const marked = Array.isArray(source.marked)
    ? source.marked.filter((i): i is number => Number.isInteger(i) && i >= 0 && i < words.length)
    : [];
  const trainingId = typeof source.trainingId === "string" && source.trainingId ? source.trainingId : null;
  return { words, marked, trainingId };
}

/** One entry per word, in take order: dimmed when Solo dropped it, highlighted when marked. */
export function originalView(original: OriginalWords): OriginalWordView[] {
  const marked = new Set(original.marked);
  return original.words.map((w, i) => ({
    text: w.word,
    dropped: w.verdict in DROP_REASONS,
    reason: DROP_REASONS[w.verdict] ?? "",
    marked: marked.has(i),
  }));
}

/** "Reset marks" removes the training take, so it shows only when there is one. */
export function resetMarksVisible(original: OriginalWords | null): boolean {
  return original !== null && original.trainingId !== null;
}
