/** The live meter's arithmetic: what the microphone heard, as bars. */

/**
 * The spectrum, folded from FFT bins into the bars a person can read.
 *
 * Logarithmic on both axes, because a linear spectrum of speech is a spike at
 * the bottom and nothing above it: the low harmonics carry the energy, the
 * consonants that tell voices apart live in the top two octaves. `edgesHz`
 * names where each bar starts, so the strip can be labelled.
 */
export const SPECTRUM_BARS = 48;

/** The bar edges, from 80 Hz to 8 kHz — the band a 16 kHz capture holds. */
export function spectrumEdges(
  sampleRate: number,
  bins: number,
  count: number = SPECTRUM_BARS,
): number[] {
  const nyquist = sampleRate / 2;
  const low = 80;
  const high = Math.min(nyquist, 8000);
  const edges: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const t = i / (count - 1);
    edges.push(low * Math.pow(high / low, t));
  }
  // Index into `bins` for each edge; the last bar owns everything to the top.
  return edges.map((hz) => Math.min(bins - 1, Math.max(0, Math.round((hz / nyquist) * bins))));
}

/**
 * One frame of bars, in 0..1 — the loudest bin of each band, on a dB scale.
 *
 * A `-100..0` dBFS range mapped linearly would leave every bar empty until
 * somebody shouted; speech sits around `-30` in its loud bands, so the floor
 * is where a quiet room is and the ceiling is full scale.
 */
export function spectrumBars(
  magnitudes: Float32Array | ArrayLike<number>,
  edges: number[],
  floorDb: number = -90,
): number[] {
  const bars: number[] = [];
  for (let i = 0; i < edges.length; i += 1) {
    const from = edges[i];
    const to = i + 1 < edges.length ? Math.max(from + 1, edges[i + 1]) : magnitudes.length;
    // −Infinity, not 0: every reading here is negative dBFS, so a peak that
    // starts at 0 would never be beaten and every bar would read the floor.
    let peak = Number.NEGATIVE_INFINITY;
    for (let bin = from; bin < to && bin < magnitudes.length; bin += 1) {
      const value = magnitudes[bin];
      if (Number.isFinite(value) && value > peak) peak = value;
    }
    const db = Number.isFinite(peak) ? peak : floorDb;
    bars.push(Math.min(1, Math.max(0, (db - floorDb) / -floorDb)));
  }
  return bars;
}

/** Whether the meter is worth painting at all: a silent room has nothing to say. */
export function meterIsQuiet(bars: number[], threshold: number = 0.04): boolean {
  for (const bar of bars) {
    if (bar > threshold) return false;
  }
  return true;
}
