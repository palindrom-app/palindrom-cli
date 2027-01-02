import { gunzipSync } from "node:zlib";
import type { TrackFilter } from "../safety/filter.js";
import type { CueItem } from "../types.js";
import { cleanClipTitle } from "./normalize.js";
import { inferUsageFromContext, isIgnorableClip } from "./parsers.js";
import { mergePieces } from "./pieces.js";

/** Premiere Pro counts time in these units, in every version. */
const TICKS_PER_SECOND = 254_016_000_000;
const MAX_XML_BYTES = 400 * 1024 * 1024;
const MAX_NESTING = 10;
const MAX_CLIPS = 100_000;

export type PremiereMedia = { filePath: string | null; relativePath: string | null };

export type PremiereProject = {
  sequence: string | null;
  cues: CueItem[];
  /** Same order as `cues`: where the project says each music file is. */
  media: PremiereMedia[];
  skipped: number;
};

/** The project holds several edits, and only a person knows which one is the episode. */
export class SequenceChoiceError extends Error {
  constructor(readonly sequences: string[], wanted?: string) {
    super(
      `${wanted ? `No single sequence is named "${wanted}"` : "This project holds several sequences"}. Choose one with --sequence: ${sequences.map((name) => `"${name}"`).join(", ")}.`,
    );
  }
}

type Piece = PremiereMedia & { name: string; track: string; start: number; end: number };
type Collected = { pieces: Piece[]; skipped: number; nested: Set<string> };

const decode = (text: string) =>
  text
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (whole, code: string) => {
      const point = /^x/i.test(code) ? parseInt(code.slice(1), 16) : Number(code);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

const escaped = (tag: string) => tag.replace(/\./g, "\\.");

function text(xml: string, tag: string): string | null {
  const found = new RegExp(`<${escaped(tag)}>([^<]*)</${escaped(tag)}>`).exec(xml);
  return found ? decode(found[1]!).trim() || null : null;
}

/** A missing time means zero; Premiere also writes a huge negative number for "not set". */
function time(xml: string, tag: string): number {
  const value = Number(text(xml, tag) ?? 0);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function refs(xml: string, tag: string): string[] {
  return [...xml.matchAll(new RegExp(`<${tag}\\b[^<>]*\\bObjectU?Ref="([^"]+)"`, "g"))].map((match) => match[1]!);
}

/** The project is a flat list of objects that point to each other. */
function indexObjects(xml: string): (id: string | undefined, tag?: string) => string {
  const places = new Map<string, { tag: string; start: number }>();
  for (const match of xml.matchAll(/<([A-Za-z]\w*) ObjectU?ID="([^"]+)"/g)) places.set(match[2]!, { tag: match[1]!, start: match.index });
  return (id, tag) => {
    const place = id === undefined ? undefined : places.get(id);
    if (!place || (tag && place.tag !== tag)) return "";
    const end = xml.indexOf(`</${place.tag}>`, place.start);
    if (end < 0) throw new Error("Damaged Premiere Pro project.");
    return xml.slice(place.start, end);
  };
}

function timecode(ticks: number): string {
  const ms = Math.round((ticks / TICKS_PER_SECOND) * 1000);
  const two = (n: number) => String(Math.floor(n)).padStart(2, "0");
  return `${two(ms / 3_600_000)}:${two((ms / 60_000) % 60)}:${two((ms / 1000) % 60)}.${String(ms % 1000).padStart(3, "0")}`;
}

/**
 * Reads the music used in a Premiere Pro project (`.prproj`), without any export. Kept: sound files placed on tracks that
 * are not muted, nested sequences included. Left out: the sound of video files, and what Premiere's Essential Sound panel
 * calls dialogue, effects or ambience. A sound marked "music" is always kept.
 */
export function parsePremiereProject(
  content: Buffer,
  options: { trackFilter?: TrackFilter | null; sequence?: string } = {},
): PremiereProject {
  const zipped = content[0] === 0x1f && content[1] === 0x8b;
  const xml = (zipped ? gunzipSync(content, { maxOutputLength: MAX_XML_BYTES }) : content).toString("utf8");
  if (!/<PremiereData\b/.test(xml.slice(0, 2000)) || !xml.trimEnd().endsWith("</PremiereData>")) {
    throw new Error("Not a complete Premiere Pro project.");
  }
  const object = indexObjects(xml);
  let clips = 0;

  const nestedIn = (item: string): string | undefined => {
    const subClip = object(refs(item, "SubClip")[0], "SubClip");
    const clip = object(refs(subClip, "Clip")[0], "AudioClip");
    return refs(object(refs(clip, "Source")[0], "AudioSequenceSource"), "Sequence")[0];
  };

  const collect = (sequenceId: string, into: Collected, window: { from: number; to: number; toRoot: (t: number) => number }, depth: number, outerTrack: string | null) => {
    const group = refs(object(sequenceId, "Sequence"), "Second").map((id) => object(id, "AudioTrackGroup")).find(Boolean) ?? "";
    for (const trackXml of refs(group, "Track").map((id) => object(id, "AudioClipTrack"))) {
      const head = trackXml.slice(0, Math.max(0, trackXml.indexOf("</Track>")));
      const items = refs(trackXml, "TrackItem");
      if (text(head, "IsMuted") === "true") {
        // Still record nested sequences on muted tracks so they are not mistaken for top-level episodes.
        for (const item of items.map((id) => object(id, "AudioClipTrackItem")).filter(Boolean)) {
          const nestedId = nestedIn(item);
          if (nestedId) into.nested.add(nestedId);
        }
        into.skipped += items.length;
        continue;
      }
      const number = `A${time(head, "Index") + 1}`;
      const name = text(head, "Name");
      const track = name ? `${number} ${name}` : (outerTrack ?? number);
      for (const item of items.map((id) => object(id, "AudioClipTrackItem")).filter(Boolean)) {
        clips += 1;
        if (clips > MAX_CLIPS) throw new Error("This project is too large to read.");
        const subClip = object(refs(item, "SubClip")[0], "SubClip");
        const clip = object(refs(subClip, "Clip")[0], "AudioClip");
        const sourceId = refs(clip, "Source")[0];
        const nestedId = refs(object(sourceId, "AudioSequenceSource"), "Sequence")[0];
        if (nestedId) into.nested.add(nestedId);

        const start = time(item, "Start");
        const from = Math.max(start, window.from);
        const to = Math.min(time(item, "End"), window.to);
        if (to <= from) continue;
        // On a clip, "muted" means that the editor turned it off.
        if (text(item, "IsMuted") === "true") {
          into.skipped += 1;
          continue;
        }
        if (nestedId) {
          if (depth >= MAX_NESTING) continue;
          const inPoint = time(clip, "InPoint");
          const rawSpeed = Number(text(clip, "PlaybackSpeed") ?? 1);
          const speed = Number.isFinite(rawSpeed) && rawSpeed !== 0 ? Math.abs(rawSpeed) : 1;
          if (rawSpeed < 0) {
            const outPoint = time(clip, "OutPoint") || inPoint + (time(item, "End") - start) * speed;
            collect(
              nestedId,
              into,
              {
                from: Math.max(0, outPoint - (to - start) * speed),
                to: Math.max(0, outPoint - (from - start) * speed),
                toRoot: (t) => window.toRoot(start + (outPoint - t) / speed),
              },
              depth + 1,
              track,
            );
          } else {
            collect(
              nestedId,
              into,
              {
                from: inPoint + (from - start) * speed,
                to: inPoint + (to - start) * speed,
                toRoot: (t) => window.toRoot(start + (t - inPoint) / speed),
              },
              depth + 1,
              track,
            );
          }
          continue;
        }

        const media = object(refs(object(sourceId, "AudioMediaSource"), "Media")[0], "Media");
        const category = text(item, "ESP.Tag");
        const isMusic = category === "music";
        const filePath = text(media, "FilePath");
        const file = filePath?.split(/[\\/]/).pop() || text(media, "Title") || text(subClip, "Name") || "";
        const otherSound = !isMusic && (category !== null || /<VideoStream\b/.test(media));
        const trackMatches = !options.trackFilter || options.trackFilter.test(track) || (outerTrack !== null && outerTrack !== track && options.trackFilter.test(outerTrack));
        if (!media || otherSound || !file || isIgnorableClip(file) || !trackMatches) {
          into.skipped += 1;
          continue;
        }
        const a = window.toRoot(from);
        const b = window.toRoot(to);
        into.pieces.push({ filePath, relativePath: text(media, "RelativePath"), name: file, track, start: Math.min(a, b), end: Math.max(a, b) });
      }
    }
  };

  const sequenceMeta = [...xml.matchAll(/<Sequence ObjectU?ID="([^"]+)"/g)].map((match) => {
    const id = match[1]!;
    return { id, name: text(object(id), "Name") ?? "" };
  });

  const collectSequence = (meta: { id: string; name: string }) => {
    const into: Collected = { pieces: [], skipped: 0, nested: new Set() };
    collect(meta.id, into, { from: 0, to: Infinity, toRoot: (t) => t }, 0, null);
    return { ...meta, ...into };
  };

  let chosen;
  if (options.sequence) {
    const wanted = options.sequence.trim().toLowerCase();
    const matching = sequenceMeta.filter((sequence) => sequence.name.toLowerCase() === wanted);
    if (matching.length !== 1) throw new SequenceChoiceError(sequenceMeta.map((sequence) => sequence.name), options.sequence);
    chosen = collectSequence(matching[0]!);
  } else {
    const sequences = sequenceMeta.map(collectSequence);
    const nested = new Set(sequences.flatMap((sequence) => [...sequence.nested]));
    const topLevel = sequences.filter((sequence) => !nested.has(sequence.id));
    const candidates = topLevel.filter((sequence) => sequence.pieces.length > 0);
    if (candidates.length > 1) throw new SequenceChoiceError(candidates.map((sequence) => sequence.name));
    chosen = candidates[0] ?? topLevel[0] ?? sequences[0];
  }
  if (!chosen) return { sequence: null, cues: [], media: [], skipped: 0 };

  const merged = mergePieces(chosen.pieces, (piece) => piece.filePath ?? piece.name, TICKS_PER_SECOND);

  const zero = time(object(chosen.id), "MZ.ZeroPoint");
  return {
    sequence: chosen.name,
    skipped: chosen.skipped,
    media: merged.map(({ filePath, relativePath }) => ({ filePath, relativePath })),
    cues: merged.map((piece, index) => ({
      cueNumber: String(index + 1),
      cueTitle: cleanClipTitle(piece.name).slice(0, 200),
      iswc: null,
      composer: null,
      publisherName: null,
      usageType: inferUsageFromContext(piece.track, piece.name),
      durationSeconds: Math.max(1, Math.round((piece.end - piece.start) / TICKS_PER_SECOND)),
      declaredShare: null,
      timecodeIn: timecode(zero + piece.start),
      timecodeOut: timecode(zero + piece.end),
      trackName: piece.track.slice(0, 120),
      rawClipName: piece.name.slice(0, 260),
    })),
  };
}
