import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { writeFileAtomic } from "../safety/files.js";
import { indexMediaFolder, type MediaStats } from "./media.js";
import { extractCueFile, type ExtractFileOptions } from "./file.js";
import { buildSocanCueSheetCsv } from "./validate.js";

/** Read on their own. A `.txt` is read only when it is a Pro Tools export. */
const EDIT_FILE = /\.(?:prproj|ptx|edl|fcpxml|txt)$/i;
/** Copies that Premiere Pro and Pro Tools make by themselves. */
const IGNORED_FOLDER = /^(?:\.|node_modules$|session file backups$|adobe premiere pro (?:auto-save|audio previews|video previews|captured))/i;
const MAX_ENTRIES = 200_000;
const STATE_FILE = ".palindrom-cue-watch.json";

export type CueWatchOutcome =
  | {
      file: string;
      status: "written" | "kept";
      /** Where the new cue sheet is. "kept": the former one was changed by hand, so the new one is beside it. */
      writtenTo: string;
      cueCount: number;
      missingComposers: number;
      media: MediaStats | null;
      notes: string[];
    }
  | { file: string; status: "no_music" }
  | { file: string; status: "error"; error: string };

export type CueWatchOptions = Omit<ExtractFileOptions, "format"> & { directory: string; outDirectory: string; lang?: "fr" | "en" };

type State = Record<string, { fingerprint: string; json?: string; csv?: string }>;

const sha = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function readState(path: string): State {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as State;
  } catch {
    // Unknown past: every existing sheet is then treated as changed by hand, and kept.
    return {};
  }
}

function write(path: string, content: string): void {
  writeFileAtomic(path, content);
}

function canonicalDir(path: string): string {
  const resolved = resolve(path);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function editFiles(directory: string, outDirectory: string): string[] {
  const found: string[] = [];
  const pending = [directory];
  let entries = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    let list;
    try {
      list = readdirSync(current, { withFileTypes: true });
    } catch (error) {
      if (current === directory) throw error;
      continue;
    }
    for (const entry of list) {
      entries += 1;
      if (entries > MAX_ENTRIES) throw new Error(`Too many files in this folder (limit: ${MAX_ENTRIES}). Choose the projects' own folder.`);
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_FOLDER.test(entry.name) && path !== outDirectory) pending.push(path);
      } else if (entry.isFile() && !entry.name.startsWith(".") && EDIT_FILE.test(entry.name)) {
        found.push(path);
      }
    }
  }
  return found.sort();
}

function isProTools(path: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const head = Buffer.alloc(2000);
    const bytes = readSync(fd, head, 0, head.length, 0);
    return /SESSION NAME:|TRACK LISTING|CLIP NAME\s+START TIME/i.test(head.subarray(0, bytes).toString("utf8"));
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Maps each relative edit path to a unique output filename stem, disambiguating `a/b` vs `a - b` only on collision. */
function outputNames(files: readonly string[], directory: string): Map<string, string> {
  const counts = new Map<string, number>();
  const flat = files.map((path) => {
    const file = relative(directory, path);
    const stem = file.split(sep).join(" - ");
    counts.set(stem, (counts.get(stem) ?? 0) + 1);
    return { file, stem };
  });
  return new Map(
    flat.map(({ file, stem }) => [file, (counts.get(stem) ?? 0) > 1 ? `${stem} (${sha(file).slice(0, 6)})` : stem]),
  );
}

/**
 * One pass over the folder: prepares a cue sheet for every edit that is new or changed. Never writes among the editor's
 * files, sends nothing, and never replaces a cue sheet that a person changed.
 */
export function scanCueFolder(options: CueWatchOptions, onOutcome?: (outcome: CueWatchOutcome) => void): CueWatchOutcome[] {
  const { directory: rawDirectory, outDirectory: rawOut, lang, ...extract } = options;
  const directory = canonicalDir(rawDirectory);
  const outDirectory = canonicalDir(rawOut);
  if (directory === outDirectory) throw new Error("--out must be another folder than the watched one.");
  const files = editFiles(directory, outDirectory);
  const stems = outputNames(files, directory);
  mkdirSync(outDirectory, { recursive: true });
  const statePath = join(outDirectory, STATE_FILE);
  const state = readState(statePath);
  const outcomes: CueWatchOutcome[] = [];
  let sharedMediaIndex: Map<string, string[]> | undefined;

  for (const path of files) {
    const file = relative(directory, path);
    let outcome: CueWatchOutcome;
    let fingerprint = "";
    try {
      const { size, mtimeMs } = statSync(path);
      fingerprint = `${size}:${Math.trunc(mtimeMs)}`;
      const previous = state[file];
      if (previous?.fingerprint === fingerprint) continue;
      if (/\.txt$/i.test(path) && !isProTools(path)) continue;

      extract.trackFilter?.reset?.();
      sharedMediaIndex ??= extract.mediaFolder
        ? indexMediaFolder(extract.mediaFolder)
        : indexMediaFolder(directory, { ignoreDirs: IGNORED_FOLDER, excludePaths: new Set([outDirectory]) });
      const result = extractCueFile(path, { ...extract, mediaIndex: sharedMediaIndex });
      if (result.document.cues.length === 0) {
        state[file] = { ...previous, fingerprint };
        outcome = { file, status: "no_music" };
      } else {
        const json = `${JSON.stringify(result.document, null, 2)}\n`;
        const csv = `\ufeff${buildSocanCueSheetCsv(result.document, lang)}\r\n`;
        const base = join(outDirectory, stems.get(file)!);
        const untouched = (target: string, known?: string) => !existsSync(target) || sha(readFileSync(target)) === known;
        const free = untouched(`${base}.json`, previous?.json) && untouched(`${base}.csv`, previous?.csv);
        const target = free ? base : `${base}.new`;
        write(`${target}.json`, json);
        write(`${target}.csv`, csv);
        state[file] = free ? { fingerprint, json: sha(json), csv: sha(csv) } : { ...previous, fingerprint };
        outcome = {
          file,
          status: free ? "written" : "kept",
          writtenTo: `${target}.csv`,
          cueCount: result.document.cues.length,
          missingComposers: result.document.cues.filter((cue) => !cue.composer).length,
          media: result.media ?? null,
          notes: result.notes ?? [],
        };
      }
      write(statePath, `${JSON.stringify(state, null, 2)}\n`);
    } catch (error) {
      // Not remembered: a file still being saved is read again at the next pass.
      outcome = { file, status: "error", error: errorText(error) };
    }
    outcomes.push(outcome);
    onOutcome?.(outcome);
  }
  return outcomes;
}

/** Repeats the pass. Reading the folder again also works on network drives, where file events do not arrive. */
export function startCueFolderWatch(options: CueWatchOptions, onOutcome: (outcome: CueWatchOutcome) => void, intervalMs = 60_000): { close(): void } {
  let lastErrors = new Map<string, string>();
  const pass = () => {
    const errors = new Map<string, string>();
    try {
      scanCueFolder(options, (outcome) => {
        if (outcome.status === "error") {
          errors.set(outcome.file, outcome.error);
          // The same problem is said once, not every minute.
          if (lastErrors.get(outcome.file) === outcome.error) return;
        }
        onOutcome(outcome);
      });
    } catch (error) {
      const message = errorText(error);
      errors.set("", message);
      if (lastErrors.get("") !== message) onOutcome({ file: options.directory, status: "error", error: message });
    }
    lastErrors = errors;
  };
  pass();
  const timer = setInterval(pass, intervalMs);
  return { close: () => clearInterval(timer) };
}
