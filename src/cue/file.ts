import { statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { readInputFile } from "../safety/files.js";
import { decodeText } from "../safety/text.js";
import { addMediaTags, AUDIO_EXTENSION, type MediaStats } from "./media.js";
import { extractCueSheet, type ExtractCueOptions, type ExtractCueResult } from "./parsers.js";
import { parsePremiereProject, type PremiereMedia } from "./premiere.js";
import { parseProToolsSession } from "./protools.js";

export const PREMIERE_PROJECT = /\.prproj$/i;
/** `.ptf` and `.pts` are older: they are refused with an explanation, not read as text. */
const PRO_TOOLS_SESSION = /\.pt[xfs]$/i;

export type ExtractFileOptions = Omit<ExtractCueOptions, "filename"> & {
  /** Folder where the music files are looked up by name. */
  mediaFolder?: string;
  /** Optional pre-built media folder index (reused across files in `cue watch`). */
  mediaIndex?: Map<string, string[]>;
  /** Premiere Pro: which edit to read, when the project holds several. */
  sequence?: string;
};

export type ExtractFileResult = Omit<ExtractCueResult, "format"> & {
  format: ExtractCueResult["format"] | "premiere";
  sequence?: string | null;
  media?: MediaStats;
  /** Pro Tools: what to check before trusting the cue sheet. */
  notes?: string[];
};

/** The music file a project points to, if it is a sound file of this computer. */
function locate(media: PremiereMedia, projectPath: string): string | null {
  for (const written of [media.relativePath?.replace(/\\/g, "/"), media.filePath]) {
    // `\\server\share`: a project received from someone must not make this computer sign in to an unknown server.
    if (!written || /^[\\/]{2}/.test(written) || !AUDIO_EXTENSION.test(written)) continue;
    const path = resolve(dirname(projectPath), written);
    try {
      if (statSync(path).isFile()) return path;
    } catch {
      // Not on this computer: the folder given by the person may hold a copy.
    }
  }
  return null;
}

/** Reads an edit (Premiere Pro project, Pro Tools session, or export of another software), then the tags of its music files. */
export function extractCueFile(path: string, options: ExtractFileOptions = {}): ExtractFileResult {
  const { mediaFolder, mediaIndex, sequence, ...rest } = options;
  const content = readInputFile(path);
  const fallbackTitle = basename(path).replace(/\.[^.]+$/, "").slice(0, 200);
  const isSession = PRO_TOOLS_SESSION.test(path);
  if (!isSession && !PREMIERE_PROJECT.test(path)) {
    const result = extractCueSheet(decodeText(content), { ...rest, filename: basename(path) });
    const withTitle = result.document.productionTitle
      ? result.document
      : { ...result.document, productionTitle: fallbackTitle };
    if (!mediaFolder && !mediaIndex) return { ...result, document: withTitle };
    const { document, stats } = addMediaTags(withTitle, { folder: mediaFolder, index: mediaIndex });
    return { ...result, document, media: stats };
  }

  const session = isSession ? parseProToolsSession(content, { trackFilter: rest.trackFilter }) : null;
  const project = session ?? parsePremiereProject(content, { trackFilter: rest.trackFilter, sequence });
  const format = session ? "protools" : "premiere";
  // An empty list, read as a CSV, gives the sheet's other fields their usual defaults.
  const empty = extractCueSheet("", { ...rest, format: "csv", productionTitle: rest.productionTitle?.trim() || fallbackTitle });
  const files = project.media.map((media) => locate(media, path));
  const { document, stats } = addMediaTags(
    { ...empty.document, sourceFormat: format, cues: project.cues },
    { folder: mediaFolder, index: mediaIndex, files },
  );
  return {
    format,
    ...("sequence" in project ? { sequence: project.sequence } : { notes: project.notes }),
    document,
    media: stats,
    stats: {
      extractedCues: project.cues.length,
      skippedEntries: project.skipped,
      totalDurationSeconds: project.cues.reduce((sum, cue) => sum + cue.durationSeconds, 0),
    },
  };
}
