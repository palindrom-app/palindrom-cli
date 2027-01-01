/*!
 * Pro Tools session layout: ported in part from ptx-session-kit, https://github.com/knobmob/ptx-session-kit
 * MIT License, Copyright (c) 2026 John Forward (jbl>>FF) / knobmob prod. Full text in THIRD_PARTY_NOTICES.md.
 */
import type { TrackFilter } from "../safety/filter.js";
import type { CueItem } from "../types.js";
import { cleanClipTitle, normalizeText } from "./normalize.js";
import { inferUsageFromContext, isIgnorableClip } from "./parsers.js";
import { mergePieces } from "./pieces.js";

const HEADER = 0x14;
const MAX_DEPTH = 40;
const MAX_GROUPS = 10;
const MAX_CLIPS = 100_000;
/** Musical positions are stored with this added. */
const TICKS_OFFSET = 1e12;
const TICKS_PER_QUARTER = 960_000;

export type ProToolsMedia = { filePath: string | null; relativePath: string | null };

export type ProToolsSession = {
  cues: CueItem[];
  /** Same order as `cues`: where the session says each music file is. */
  media: ProToolsMedia[];
  skipped: number;
  /** What a person must know before trusting the cue sheet. */
  notes: string[];
};

/** The layout is not documented by Avid: anything unexpected stops the reading rather than giving wrong times. */
export class ProToolsReadError extends Error {
  constructor(reason: string) {
    super(`This Pro Tools session cannot be read directly (${reason}). In Pro Tools: File > Export > Session Info as Text, then use the .txt.`);
  }
}

type Block = { type: number; at: number; end: number; kids: Block[] };
type Source = ProToolsMedia & { name: string };
type Clip = { name: string; offset: number; length: number; sync: number; file: number };
type Group = { offset: number; length: number; playlist: number };
type Entry = { kind: "clip" | "fade" | "group"; index: number; position: number; musical: boolean; muted: boolean; loop: Buffer | null };
type Piece = { source: Source; track: string; start: number; end: number };

/** First byte of the content types that exist. Bytes that only look like a block are told apart with it. */
const FAMILIES = new Set([0x00, 0x0f, 0x10, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x2a, 0x40, 0x43, 0x44, 0x45, 0x47, 0x48, 0xff]);
const LEAVES = new Set([0x0002, 0x1028, 0x204d, 0x260a, 0x262f, 0x2637]);

/** Frames per second of each timecode choice: numerator, denominator, drop frame. */
const TIMECODE_RATES: Record<number, [number, number, boolean]> = {
  1: [24, 1, false],
  2: [25, 1, false],
  3: [30_000, 1001, false],
  5: [30_000, 1001, true],
  7: [30, 1, false],
  8: [30, 1, true],
  9: [24_000, 1001, false],
};

function unscramble(content: Buffer): Buffer {
  if (content.length < HEADER + 9 || content[0] !== 0x03 || content.toString("latin1", 1, 17) !== "0010111100101011") {
    throw new ProToolsReadError("not a complete session");
  }
  if (content[0x12] !== 5) throw new ProToolsReadError("saved by a version older than Pro Tools 10");
  let step = 0;
  while (step < 256 && ((step * 11) & 0xff) !== content[0x13]) step += 1;
  step = -step & 0xff;
  const data = Buffer.from(content);
  for (let i = HEADER; i < data.length; i += 1) data[i]! ^= (((i >> 12) & 0xff) * step) & 0xff;
  return data;
}

function parseBlocks(data: Buffer, from: number, to: number, depth = 0): Block[] {
  const blocks: Block[] = [];
  let at = from;
  while (at + 9 <= to) {
    const size = data[at] === 0x5a ? data.readUInt32LE(at + 3) : 0;
    const end = at + 7 + size;
    const type = data.readUInt16LE(at + 7);
    if (size < 2 || end > to || (depth > 0 && (data.readUInt16LE(at + 1) > 64 || !FAMILIES.has(type >> 8)))) {
      at += 1;
      continue;
    }
    // A list of playlists starts with their number, which may look like a block.
    const inside = at + 9 + (type === 0x1054 ? 4 : 0);
    const kids = LEAVES.has(type) || depth >= MAX_DEPTH || inside > end ? [] : parseBlocks(data, inside, end, depth + 1);
    blocks.push({ type, at: at + 9, end, kids });
    at = end;
  }
  return blocks;
}

function* walk(blocks: Block[], except?: number): Generator<Block> {
  for (const block of blocks) {
    if (block.type === except) continue;
    yield block;
    yield* walk(block.kids, except);
  }
}

function find(blocks: Block[], type: number): Block | undefined {
  for (const block of walk(blocks)) if (block.type === type) return block;
  return undefined;
}

const number = (data: Buffer, at: number, bytes: number) => {
  let value = 0;
  for (let i = bytes - 1; i >= 0; i -= 1) value = value * 256 + data.readUInt8(at + i);
  return value;
};
const withoutOffset = (value: number) => (value >= TICKS_OFFSET ? value - TICKS_OFFSET : value);

/** A text after its length. */
function label(data: Buffer, at: number): { text: string; end: number } {
  const length = data.readUInt32LE(at);
  if (length > 1024 || at + 4 + length > data.length) throw new ProToolsReadError("unexpected name");
  return { text: data.toString("utf8", at + 4, at + 4 + length), end: at + 4 + length };
}

/** The audio files, with their folders: each folder or file gives the number of the folder that holds it. */
function readSources(data: Buffer, tree: Block[]): Source[] {
  const list = find(find(tree, 0x1004)?.kids ?? [], 0x103a);
  if (!list) return [];
  const nodes: { kind: number; parent: number; name: string }[] = [];
  let at = list.at + 4;
  while (at + 9 <= list.end) {
    const name = label(data, at + 5);
    nodes.push({ kind: data[at]!, parent: data.readUInt32LE(at + 1), name: name.text });
    at = name.end + 4;
  }
  return nodes
    .filter((node) => node.kind === 2)
    .map(({ name, parent }) => {
      const folders: string[] = [];
      const visited = new Set<number>();
      for (let idx = parent; idx < nodes.length && !visited.has(idx); idx = nodes[idx]!.parent) {
        visited.add(idx);
        folders.unshift(nodes[idx]!.name);
      }
      const path = [...folders, name].join("/");
      return {
        name,
        relativePath: folders.length > 0 ? `${folders.at(-1)}/${name}` : name,
        // macOS also shows its own disk in /Volumes.
        filePath: folders.length === 0 ? null : /^[a-z]:/i.test(path) ? path : `/Volumes/${path}`,
      };
    });
}

/** Where a clip starts in its file, and its length: numbers whose sizes are written before them. */
function readRegion(data: Buffer, region: Block) {
  const name = label(data, region.at);
  if (name.end + 5 > region.end) throw new ProToolsReadError("unexpected clip");
  const [, first, second, third] = data.subarray(name.end, name.end + 5);
  const sizes = [first! >> 4, second! & 15, second! >> 4, third! >> 4, third! & 15];
  if (sizes.some((size) => size > 8)) throw new ProToolsReadError("unexpected clip");
  let at = name.end + 5;
  const [offset, sync, length] = sizes.map((size) => {
    const value = number(data, at, size);
    at += size;
    return value;
  });
  return { name: name.text, offset: withoutOffset(offset!), sync: sync!, length: length! };
}

function readClips(data: Buffer, tree: Block[]): Clip[] {
  const clips: Clip[] = [];
  // 0x2634 is the library of MIDI clips.
  for (const block of walk(tree, 0x2634)) {
    if (block.type !== 0x2629 || block.kids[0]?.type !== 0x2628) continue;
    const region = block.kids[0];
    clips.push({ ...readRegion(data, region), file: data.readUInt32LE(region.end) });
  }
  return clips;
}

function readGroups(data: Buffer, tree: Block[]): Group[] {
  return (find(tree, 0x262c)?.kids ?? [])
    .filter((block) => block.type === 0x262b && block.kids[0]?.type === 0x2628)
    .map((block) => {
      const region = block.kids[0]!;
      const details = region.kids.find((kid) => kid.type === 0x2523);
      const at = (details?.kids.at(-1)?.end ?? Infinity) + 16;
      if (!details || at + 4 > details.end) throw new ProToolsReadError("unexpected clip group");
      const { offset, length } = readRegion(data, region);
      return { offset, length, playlist: data.readUInt32LE(at) };
    });
}

function readPlaylists(data: Buffer, list: Block | undefined): { name: string; entries: Entry[] }[] {
  return (list?.kids ?? [])
    .filter((block) => block.type === 0x1052)
    .map((playlist) => {
      const entries: Entry[] = [];
      for (const slot of walk(playlist.kids)) {
        const entry = slot.type === 0x1050 ? slot.kids[0] : undefined;
        if (entry?.type !== 0x104f || entry.end - entry.at < 19) continue;
        const own = data.subarray(entry.at, entry.end);
        const musical = own[14] === 0x40;
        const raw = number(own, 7, 5);
        entries.push({
          kind: own[18] === 1 ? "group" : data[entry.end] === 1 ? "fade" : "clip",
          index: own.readUInt16LE(2),
          position: raw >= 2 ** 39 && !musical && raw < TICKS_OFFSET ? raw - 2 ** 40 : withoutOffset(raw),
          musical,
          muted: own[0] === 1,
          loop: (() => {
            const loop = entry.kids.find((kid) => kid.type === 0x242b);
            return loop ? data.subarray(loop.at, loop.end) : null;
          })(),
        });
      }
      return { name: label(data, playlist.at).text, entries };
    });
}

type Track = { name: string; silent: boolean; playlists: number[] };

/** Audio tracks, with the playlist each one plays: the others are former versions, kept by the editor. */
function readTracks(data: Buffer, tree: Block[]): Track[] {
  const list = find(tree, 0x2519);
  const channels = tree.find((block) => block.type === 0x2624)?.kids ?? [];
  if (!list) throw new ProToolsReadError("no track list");
  const before = data.readUInt32LE(list.at + 10);
  if (before > 4096) throw new ProToolsReadError("unexpected track list");
  const count = data.readUInt32LE(list.at + 14 + 2 * before);
  let at = list.at + 18 + 2 * before;
  const names: { kind: number; name: string }[] = [];
  for (let i = 0; i < count; i += 1) {
    const kind = data.readUInt16LE(at);
    const name = label(data, at + 2);
    if (data.readUInt32LE(name.end + 6) !== 0x2a) throw new ProToolsReadError("unexpected track list");
    names.push({ kind, name: name.text });
    at = name.end + 6 + 15;
  }
  if (names.length !== channels.length) throw new ProToolsReadError("tracks and mixer do not match");

  const versions = (find(tree, 0x1015)?.kids ?? [])
    .filter((block) => block.type === 0x1014)
    .map((block) => {
      const { end } = label(data, block.at);
      const width = data.readUInt32LE(end + 1);
      if (width > 64 || end + 5 + 2 * width > block.end) throw new ProToolsReadError("unexpected playlist");
      return Array.from({ length: width }, (_, i) => data.readUInt16LE(end + 5 + 2 * i));
    });

  const tracks: Track[] = [];
  names.forEach(({ kind, name }, index) => {
    if (kind !== 0) return;
    const channel = channels[index]!;
    const box = channel.kids.find((kid) => kid.type === 0x261b);
    const view = channel.kids.find((kid) => kid.type === 0x200b);
    if (channel.type !== 0x261c || !box || !view || view.at - 9 < box.end + 4) throw new ProToolsReadError("unexpected track");
    const playlists = versions[data.readUInt32LE(box.end)];
    if (!playlists) throw new ProToolsReadError("a track without playlist");
    // The track's own strip is the first one that has an output; the next ones are its sends.
    const strip = [...walk([channel])].find((block) => block.type === 0x260d && block.kids.some((kid) => kid.type === 0x260e));
    const output = strip?.kids.find((kid) => kid.type === 0x260e);
    const state = strip?.kids.find((kid) => kid.type === 0x1029);
    if (!output || !state) throw new ProToolsReadError("unexpected mixer");
    tracks.push({ name, playlists, silent: data[output.at + 3] === 0 || data[state.at + 5] === 1 });
  });
  return tracks;
}

/** Seconds from the session's start, for a position in bars and beats. */
function readTempo(data: Buffer, tree: Block[]): (ticks: number) => number {
  // The map is stored twice, and Pro Tools uses the second one.
  const maps = [...walk(tree)].filter((block) => block.type === 0x2028);
  const map = maps[1] ?? maps[0];
  return (ticks) => {
    if (!map || data.toString("latin1", map.at, map.at + 5) !== "Tempo") throw new ProToolsReadError("no tempo");
    const count = data.readUInt32LE(map.at + 11);
    let seconds = 0;
    let from = 0;
    let bpm = 0;
    for (let i = 0; i < count; i += 1) {
      const at = map.at + 19 + 61 * i;
      if (at + 61 > map.end || data.toString("latin1", at, at + 5) !== "Const") throw new ProToolsReadError("a tempo that changes gradually");
      const start = i === 0 ? 0 : withoutOffset(number(data, at + 30, 5));
      if (start > ticks) break;
      if (bpm) seconds += ((start - from) / TICKS_PER_QUARTER) * (60 / bpm);
      from = start;
      bpm = data.readDoubleLE(at + 40);
      if (!(bpm > 0 && bpm < 10_000)) throw new ProToolsReadError("unexpected tempo");
    }
    if (!bpm) throw new ProToolsReadError("no tempo");
    return seconds + ((ticks - from) / TICKS_PER_QUARTER) * (60 / bpm);
  };
}

const two = (value: number) => String(Math.floor(value)).padStart(2, "0");

/** Timecode as Pro Tools shows it. The session's start is a number of frames. */
function readTimecode(data: Buffer, tree: Block[]): ((seconds: number) => string) | null {
  const block = find(tree, 0x204d);
  const rate = block && block.end - block.at >= 13 ? TIMECODE_RATES[data.readUInt32LE(block.at)] : undefined;
  if (!block || !rate) return null;
  const [numerator, denominator, drop] = rate;
  const first = data.readUInt32LE(block.at + 9);
  const nominal = Math.ceil(numerator / denominator);
  return (seconds) => {
    let frames = first + Math.round((seconds * numerator) / denominator);
    if (drop) {
      // Two frame numbers are skipped each minute, except every tenth one.
      const tens = Math.floor(frames / 17_982);
      const rest = frames % 17_982;
      frames += 18 * tens + (rest >= 2 ? 2 * Math.floor((rest - 2) / 1798) : 0);
    }
    const total = Math.floor(frames / nominal);
    return `${two((total / 3600) % 24)}:${two((total / 60) % 60)}:${two(total % 60)}${drop ? ";" : ":"}${two(frames % nominal)}`;
  };
}

function clock(seconds: number): string {
  const ms = Math.round(seconds * 1000);
  return `${two(ms / 3_600_000)}:${two((ms / 60_000) % 60)}:${two((ms / 1000) % 60)}.${String(ms % 1000).padStart(3, "0")}`;
}

/** `MX 1`, `MUS_02`, `Musique`, `Songs`: how sound editors name their music tracks. */
const isMusicTrack = (name: string) =>
  /\b(?:mx|mus|music|musics|musique|musiques|songs?|chansons?|score)\s?\d*[a-d]?\b/.test(normalizeText(name.replace(/[_-]/g, " ")));

const names = (list: string[]) => {
  const shown = [...new Set(list)];
  return shown.slice(0, 12).join(", ") + (shown.length > 12 ? `… (${shown.length})` : "");
};

/** Channels of a same recording: `Theme.L.wav` and `Theme.R.wav`, `Theme.A1.wav`. */
const recordingOf = (file: string) => file.toLowerCase().replace(/\.(?:l|r|c|ls|rs|lfe|a\d+)(?=\.[a-z0-9]+$)/, "");

/**
 * Reads the music used in a Pro Tools session (`.ptx`, Pro Tools 10 or later), without any export. Kept: the clips each
 * audio track plays, clip groups included. Left out: muted clips, muted or inactive tracks, and former versions of a track.
 * When some tracks are named as music, only those are read, and `notes` says which ones were not.
 */
export function parseProToolsSession(content: Buffer, options: { trackFilter?: TrackFilter | null } = {}): ProToolsSession {
  try {
    return readSession(content, options);
  } catch (error) {
    // Read past the end of the file.
    if (error instanceof RangeError) throw new ProToolsReadError("damaged, or a new layout");
    throw error;
  }
}

function readSession(content: Buffer, options: { trackFilter?: TrackFilter | null }): ProToolsSession {
  const data = unscramble(content);
  const tree = parseBlocks(data, HEADER, data.length);
  // A session ends with its table of contents. Without it, the file is still being saved or copied.
  const last = tree.at(-1);
  if (last?.type !== 0x0002 || last.end !== data.length) throw new ProToolsReadError("incomplete file");
  const format = find(tree, 0x1028);
  const sampleRate = format ? data.readUInt32LE(format.at + 2) : 0;
  if (sampleRate < 8_000 || sampleRate > 400_000) throw new ProToolsReadError("unknown sample rate");

  const sources = readSources(data, tree);
  const clips = readClips(data, tree);
  const groups = readGroups(data, tree);
  const playlists = readPlaylists(data, tree.find((block) => block.type === 0x1054));
  const grouped = readPlaylists(data, find(find(tree, 0x2428)?.kids ?? [], 0x1054));
  const tracks = readTracks(data, tree);
  const tempo = readTempo(data, tree);
  const timecode = readTimecode(data, tree);

  const pieces: Piece[] = [];
  const looped: string[] = [];
  let skipped = 0;
  let read = 0;

  /** `origin` is where the group starts, `from` and `to` the part of it that is heard: seconds. */
  const collect = (
    entries: Entry[],
    track: string,
    place: (entry: Entry) => number,
    from: number,
    to: number,
    depth: number,
    baseTicks = 0,
  ) => {
    for (const entry of entries) {
      if (entry.kind === "fade") continue;
      read += 1;
      if (read > MAX_CLIPS) throw new ProToolsReadError("too large");
      if (entry.muted) {
        skipped += 1;
        continue;
      }
      const timelineTicks = baseTicks + (entry.musical ? entry.position : 0);
      if (entry.kind === "group") {
        const group = groups[entry.index];
        const inside = group && grouped[group.playlist];
        if (!group || !inside || depth >= MAX_GROUPS) throw new ProToolsReadError("unexpected clip group");
        const start = place(entry);
        const seconds = (value: number, musical: boolean) =>
          musical ? tempo(timelineTicks + value) - tempo(timelineTicks) : value / sampleRate;
        const musical = entry.musical && inside.entries.some((member) => member.musical);
        const shift = seconds(group.offset, musical);
        collect(
          inside.entries,
          track,
          (member) => start + seconds(member.position, member.musical) - shift,
          Math.max(from, start),
          Math.min(to, start + seconds(group.length, musical)),
          depth + 1,
          musical ? Math.max(0, timelineTicks - group.offset) : timelineTicks,
        );
        continue;
      }
      const clip = clips[entry.index];
      const source = clip && sources[clip.file];
      if (!clip || !source) throw new ProToolsReadError("a clip without file");
      if (isIgnorableClip(source.name) || isIgnorableClip(clip.name)) {
        skipped += 1;
        continue;
      }
      // Pro Tools places a clip by its sync point.
      const start = place(entry) - clip.sync / sampleRate;
      let length = clip.length / sampleRate;
      if (entry.loop) {
        looped.push(clip.name);
        const loop = entry.loop;
        if (loop[0] === 2 && loop.length >= 47) {
          const once = number(loop, 39, 7);
          length = loop.readUInt32LE(27) * (loop[46] === 0x40 ? tempo(timelineTicks + once) - tempo(timelineTicks) : once / sampleRate);
        }
      }
      const heard = { start: Math.max(start, from, 0), end: Math.min(start + length, to) };
      if (heard.end > heard.start) pieces.push({ source, track, ...heard });
    }
  };

  const playing = tracks
    .map((track) => ({ ...track, channels: track.playlists.map((index) => playlists[index] ?? null) }))
    .map((track) => {
      if (track.channels.includes(null)) throw new ProToolsReadError("a track without playlist");
      return { ...track, channels: track.channels.map((channel) => channel!.entries.filter((entry) => entry.kind !== "fade")) };
    })
    .filter((track) => track.channels.some((entries) => entries.length > 0));

  const heard = playing.filter((track) => !track.silent);
  const named = options.trackFilter ? [] : heard.filter((track) => isMusicTrack(track.name));
  const kept = heard.filter((track) => (options.trackFilter ? options.trackFilter.test(track.name) : named.length === 0 || named.includes(track)));
  for (const track of playing) {
    if (!kept.some((other) => other.name === track.name && other.channels === track.channels)) skipped += track.channels[0]?.length ?? 0;
  }
  for (const track of kept) {
    // One playlist per channel: the same music twice, joined below.
    for (const entries of track.channels) collect(entries, track.name, (entry) => (entry.musical ? tempo(entry.position) : entry.position / sampleRate), 0, Infinity, 0);
  }

  const notes: string[] = [];
  const left = heard.filter((track) => !kept.includes(track)).map((track) => track.name);
  if (named.length > 0 && left.length > 0) {
    notes.push(`Only the tracks named as music were read: ${names(named.map((track) => track.name))}. Not read: ${names(left)}. Choose others with --track.`);
  } else if (!options.trackFilter && named.length === 0 && kept.length > 1) {
    notes.push(`No track is named as music, so all were read: ${names(kept.map((track) => track.name))}. Choose the music with --track.`);
  }
  if (looped.length > 0) notes.push(`Looped clips, check their duration: ${names(looped)}.`);
  if (!timecode) notes.push("Unknown timecode: times are counted from the session's start.");

  const merged = mergePieces(pieces, (piece) => recordingOf(piece.source.filePath ?? piece.source.name), 1);
  const time = timecode ?? clock;
  return {
    skipped,
    notes,
    media: merged.map(({ source }) => ({ filePath: source.filePath, relativePath: source.relativePath })),
    cues: merged.map((piece, index) => ({
      cueNumber: String(index + 1),
      cueTitle: cleanClipTitle(piece.source.name).slice(0, 200),
      iswc: null,
      composer: null,
      publisherName: null,
      usageType: inferUsageFromContext(piece.track, piece.source.name),
      durationSeconds: Math.max(1, Math.round(piece.end - piece.start)),
      declaredShare: null,
      timecodeIn: time(piece.start),
      timecodeOut: time(piece.end),
      trackName: piece.track.slice(0, 120),
      rawClipName: piece.source.name.slice(0, 260),
    })),
  };
}
