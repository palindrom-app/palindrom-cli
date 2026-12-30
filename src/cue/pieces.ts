/** Pieces of the same music closer than this are one cue: a cut in the middle of a song, two channels, a crossfade. */
const SAME_CUE_GAP_SECONDS = 0.1;

/** Joins the pieces of a same file that touch, whatever their track. Times are in units of `perSecond`. */
export function mergePieces<T extends { start: number; end: number }>(pieces: T[], fileOf: (piece: T) => string, perSecond: number): T[] {
  const merged: T[] = [];
  const lastOf = new Map<string, T>();
  for (const piece of [...pieces].sort((a, b) => a.start - b.start)) {
    const file = fileOf(piece);
    const last = lastOf.get(file);
    if (last && piece.start <= last.end + SAME_CUE_GAP_SECONDS * perSecond) {
      last.end = Math.max(last.end, piece.end);
      continue;
    }
    const cue = { ...piece };
    lastOf.set(file, cue);
    merged.push(cue);
  }
  return merged;
}
