import { createContext, Script } from "node:vm";

/** What the parsers need to keep or skip a track: a RegExp fits. */
export type TrackFilter = { test(track: string): boolean; reset?(): void };

const MAX_TOTAL_MS = 1_000;
const MAX_CACHED_TRACKS = 10_000;

/** A track filter written by a person or an assistant. Some patterns never finish: this one is stopped, for the whole file. */
export function createTrackFilter(pattern: string): TrackFilter {
  new RegExp(pattern, "i"); // Refuses an invalid pattern right away.
  const context = createContext({ pattern, track: "" });
  new Script('var __re = new RegExp(pattern, "i");').runInContext(context, { timeout: MAX_TOTAL_MS });
  const script = new Script("__re.test(track)");
  const known = new Map<string, boolean>();
  let left = MAX_TOTAL_MS;
  return {
    reset() {
      left = MAX_TOTAL_MS;
      if (known.size >= MAX_CACHED_TRACKS) known.clear();
    },
    test(track) {
      const seen = known.get(track);
      if (seen !== undefined) return seen;
      if (left < 1) throw new Error("The track pattern is too slow: simplify it.");
      const start = performance.now();
      try {
        context.track = track;
        const result = script.runInContext(context, { timeout: Math.ceil(left) }) as boolean;
        if (known.size < MAX_CACHED_TRACKS) known.set(track, result);
        return result;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
          throw new Error("The track pattern is too slow: simplify it.");
        }
        throw error;
      } finally {
        left -= performance.now() - start;
      }
    },
  };
}
