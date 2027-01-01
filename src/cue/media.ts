import { readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { CueItem, CueSheetDocument } from "../types.js";
import { normalizeIswc } from "./normalize.js";
import { readMusicTags, type MusicTags } from "./tags.js";

export const AUDIO_EXTENSION = /\.(?:wav|bwf|aif|aiff|aifc|mp3|flac|m4a)$/i;
const MAX_ENTRIES = 200_000;

export type MediaStats = {
  /** Cues whose music file was found in the folder. */
  filesFound: number;
  composersFilled: number;
  iswcFilled: number;
  /** Cues left as they were: several files have this name and do not say the same thing. */
  ambiguous: number;
};

// macOS and Windows do not write accents the same way in file names.
const key = (name: string) => name.normalize("NFC").trim().toLowerCase();
const stem = (name: string) => key(name).replace(AUDIO_EXTENSION, "");
/** Split stereo/surround/multi-mono files: `Theme.L.wav`, `Theme.R.wav`, `Theme.A1.wav`. */
const withoutChannel = (name: string) => name.replace(/\.(?:l|r|c|ls|rs|lfe|a\d+)$/, "");

/** Names under which a clip's file may be found, surest first. Pro Tools adds `-01` or `.L` to the file's name. */
function clipKeys(clipName: string): string[] {
  const name = key(clipName);
  const region = withoutChannel(name.replace(/-\d{2,3}$/, ""));
  return [...new Set([name, stem(name), withoutChannel(stem(name)), region, stem(region), withoutChannel(stem(region))])];
}

export function indexMediaFolder(
  folder: string,
  options: { ignoreDirs?: RegExp; excludePaths?: ReadonlySet<string> } = {},
): Map<string, string[]> {
  if (!statSync(folder).isDirectory()) throw new Error(`Not a folder: ${folder}`);
  const index = new Map<string, string[]>();
  const pending = [folder];
  let entries = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    let list;
    try {
      list = readdirSync(current, { withFileTypes: true });
    } catch (error) {
      if (current === folder) throw error;
      continue;
    }
    for (const entry of list) {
      entries += 1;
      if (entries > MAX_ENTRIES) throw new Error(`Too many files in this folder (limit: ${MAX_ENTRIES}). Choose the project's own folder.`);
      if (entry.name.startsWith(".")) continue;
      const path = join(current, entry.name);
      // Links are neither files nor directories here: they are not followed.
      if (entry.isDirectory()) {
        if (!options.ignoreDirs?.test(entry.name) && !options.excludePaths?.has(path)) pending.push(path);
      }
      if (!entry.isFile() || !AUDIO_EXTENSION.test(entry.name)) continue;
      for (const name of new Set([key(entry.name), stem(entry.name), withoutChannel(stem(entry.name))])) {
        const same = index.get(name);
        if (same) same.push(path);
        else index.set(name, [path]);
      }
    }
  }
  return index;
}

/** One answer for files with the same name (copies, left and right channels), or null when they disagree. */
function mergeTags(all: readonly MusicTags[]): MusicTags | null {
  const merged = { ...all[0]! };
  for (const tags of all.slice(1)) {
    for (const field of Object.keys(merged) as (keyof MusicTags)[]) {
      if (merged[field] && tags[field] && merged[field] !== tags[field]) return null;
      merged[field] ??= tags[field];
    }
  }
  return merged;
}

/**
 * Completes cues with what their music files say: the file the project points to (`files`, same order as the cues), or
 * the one with the same name in `folder`. Only facts written in the file: an
 * artist is never taken for a composer, nor a label for a publisher. What the export already says is kept.
 */
export function addMediaTags(
  document: CueSheetDocument,
  { folder, files, index: existingIndex }: { folder?: string; files?: readonly (string | null)[]; index?: Map<string, string[]> },
): { document: CueSheetDocument; stats: MediaStats } {
  const index = existingIndex ?? (folder ? indexMediaFolder(folder) : new Map<string, string[]>());
  const cache = new Map<string, MusicTags>();
  const tagsOf = (path: string) => {
    const known = cache.get(path) ?? readMusicTags(path);
    cache.set(path, known);
    return known;
  };
  const stats: MediaStats = { filesFound: 0, composersFilled: 0, iswcFilled: 0, ambiguous: 0 };

  const cues = document.cues.map((cue, position): CueItem => {
    const known = files?.[position];
    const paths = known ? [known] : clipKeys(cue.rawClipName ?? cue.cueTitle).map((name) => index.get(name)).find(Boolean);
    if (!paths) return cue;
    const tags = mergeTags(paths.map(tagsOf));
    if (!tags) {
      stats.ambiguous += 1;
      return cue;
    }
    stats.filesFound += 1;
    const iswc = normalizeIswc(tags.iswc);
    if (!cue.composer && tags.composer) stats.composersFilled += 1;
    if (!cue.iswc && iswc) stats.iswcFilled += 1;
    // A cue that already names its composer or work comes from a prepared list: its title was chosen by a person.
    const prepared = Boolean(cue.composer || cue.iswc);
    return {
      ...cue,
      cueTitle: prepared ? cue.cueTitle : (tags.title ?? cue.cueTitle),
      composer: cue.composer ?? tags.composer,
      iswc: cue.iswc ?? iswc,
      mediaFile: basename(paths[0]!).slice(0, 260),
      artist: tags.artist,
      isrc: tags.isrc,
      publisherOrLabel: tags.publisherOrLabel,
    };
  });
  return { document: { ...document, cues }, stats };
}
