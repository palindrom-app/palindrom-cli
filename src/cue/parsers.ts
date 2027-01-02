import type { TrackFilter } from "../safety/filter.js";
import { stripXmlElements, xmlElements } from "../safety/xml.js";
import type { CueItem, CueSheetDocument } from "../types.js";
import { cleanClipTitle, normalizeCueUsageType, normalizeIswc, normalizeText, parseCueDurationSeconds, parseTimelinePositionSeconds, smpteToSeconds } from "./normalize.js";
import { mergePieces } from "./pieces.js";

export const SUPPORTED_CUE_FORMATS = ["auto", "protools", "edl", "fcpxml", "csv"] as const;
export type SupportedCueFormat = (typeof SUPPORTED_CUE_FORMATS)[number];

export type ExtractCueOptions = {
  format?: SupportedCueFormat;
  filename?: string;
  fps?: number;
  trackFilter?: TrackFilter | null;
  productionTitle?: string;
  episodeTitle?: string | null;
  episodeNumber?: string | null;
  broadcaster?: string | null;
  airDate?: string | null;
  territory?: string;
};

export type ExtractCueResult = {
  format: Exclude<SupportedCueFormat, "auto">;
  document: CueSheetDocument;
  stats: {
    extractedCues: number;
    skippedEntries: number;
    totalDurationSeconds: number;
  };
};

/** Detects the post-production export format from filename and content. */
export function detectCueFormat(content: string, filename?: string): Exclude<SupportedCueFormat, "auto"> {
  const ext = filename?.toLowerCase().split(".").pop() ?? "";
  const head = content.slice(0, 2000);

  if (ext === "edl" || (/^TITLE:/m.test(head) && /^\d{3,4}\s+\S+\s+(?:A\d*|AA|AA\/V|V\d*|B|NONE)\s+/m.test(head))) {
    return "edl";
  }
  if (ext === "fcpxml" || /<fcpxml\b|<xmeml\b/i.test(head)) {
    return "fcpxml";
  }
  if (/SESSION NAME:|TRACK LISTING|CLIP NAME\s+START TIME/i.test(head)) {
    return "protools";
  }
  if (ext === "csv" || ext === "tsv") {
    return "csv";
  }
  if (head.includes("\t") && /START TIME/i.test(head)) {
    return "protools";
  }
  return "csv";
}

export function isIgnorableClip(name: string): boolean {
  const norm = normalizeText(name);
  if (!norm) return true;
  // Only drop bare technical markers for `fade`/`silence`/`tone` so real songs ("Fade Into You", "Silence") are never lost.
  if (/^(?:fade(?:\s*(?:in|out))?|crossfade|xfade|silence|tone)(?:\s*\d+)?$/.test(norm)) return true;
  return /^(?:crossfade|xfade|room tone|ambience|sfx|foley|bip|2\s*pop|1\s*khz|test tone|bars? tone|slug|bl)\b/.test(norm);
}

const UPPER_CODE = (code: string) => new RegExp(`(?:^|[^A-Za-z0-9])${code}(?:[^A-Za-z0-9]|$)`);

export function inferUsageFromContext(trackName: string | null, rawClipName: string): CueItem["usageType"] {
  const combined = `${trackName ?? ""} ${rawClipName}`;
  const norm = normalizeText(combined.replace(/[_-]/g, " "));
  // Short 2-letter CISAC codes (MT/ET/LT) are matched in uppercase only so French "et" ("and") never triggers `end_title`.
  if (/\b(main title|opening|generique debut|ouverture)\b/.test(norm) || UPPER_CODE("MT").test(combined)) return "main_title";
  if (/\b(end title|end credits|closing|generique fin|generique de fin)\b/.test(norm) || UPPER_CODE("ET").test(combined)) return "end_title";
  if (/\b(logo|bumper|stinger|sting|indicatif)\b/.test(norm) || UPPER_CODE("LT").test(combined)) return "logo_bumper";
  if (/\b(vocal|vox|chant)\b/.test(norm)) return "background_vocal";
  return "background_instrumental";
}

function parseProToolsTimecodeFormat(value: string): number | null {
  const match = /(\d+(?:\.\d+)?)/.exec(value);
  if (!match) return null;
  const rate = Number(match[1]);
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

/**
 * Parses Pro Tools Session Info `.txt` exports (`File -> Export -> Session Info as Text...` with Track EDL checked).
 * Deterministic: reads `TRACK NAME:` headers and tab-separated `CHANNEL / EVENT / CLIP NAME / START TIME / END TIME / DURATION / STATE` rows.
 */
export function parseProToolsSessionText(
  content: string,
  options: { fps?: number; trackFilter: TrackFilter | null },
): { sessionName: string | null; cues: CueItem[]; skipped: number } {
  const lines = content.split(/\r?\n/);
  let sessionName: string | null = null;
  let detectedFps: number | null = null;
  let currentTrack: string | null = null;
  let trackSilent = false;
  let inTrackTable = false;
  let colIndex = { channel: -1, event: -1, clip: -1, start: -1, end: -1, duration: -1, state: -1 };
  let seenTrackEvents = new Map<string, Set<number>>();
  const cues: CueItem[] = [];
  let skipped = 0;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();

    const sessionMatch = /^SESSION NAME:\s*(.+)$/i.exec(trimmed);
    if (sessionMatch) {
      sessionName = sessionMatch[1]!.trim();
      continue;
    }

    const tcFormatMatch = /^TIMECODE FORMAT:\s*(.+)$/i.exec(trimmed);
    if (tcFormatMatch) {
      detectedFps = parseProToolsTimecodeFormat(tcFormatMatch[1]!);
      continue;
    }

    const trackMatch = /^TRACK NAME:\s*(.+)$/i.exec(trimmed);
    if (trackMatch) {
      currentTrack = trackMatch[1]!.trim();
      trackSilent = false;
      inTrackTable = false;
      seenTrackEvents = new Map<string, Set<number>>();
      colIndex = { channel: -1, event: -1, clip: -1, start: -1, end: -1, duration: -1, state: -1 };
      continue;
    }

    if (!inTrackTable && currentTrack) {
      const trackStateMatch = /^STATE:\s*(.*)$/i.exec(trimmed);
      if (trackStateMatch) {
        if (/\b(?:muted|inactive)\b/i.test(trackStateMatch[1]!)) trackSilent = true;
        continue;
      }
    }

    if (!trimmed) {
      inTrackTable = false;
      continue;
    }

    const cols = line.split("\t").map((c) => c.trim());
    if (cols.some((c) => /^CLIP NAME$/i.test(c)) && cols.some((c) => /^DURATION$/i.test(c) || /^START TIME$/i.test(c))) {
      colIndex = {
        channel: cols.findIndex((c) => /^CHANNEL$/i.test(c)),
        event: cols.findIndex((c) => /^EVENT$/i.test(c)),
        clip: cols.findIndex((c) => /^CLIP NAME$/i.test(c)),
        start: cols.findIndex((c) => /^START TIME$/i.test(c)),
        end: cols.findIndex((c) => /^END TIME$/i.test(c)),
        duration: cols.findIndex((c) => /^DURATION$/i.test(c)),
        state: cols.findIndex((c) => /^STATE$/i.test(c)),
      };
      inTrackTable = colIndex.clip >= 0;
      continue;
    }

    if (!inTrackTable) continue;
    if (trackSilent) {
      skipped += 1;
      continue;
    }
    if (options.trackFilter && (!currentTrack || !options.trackFilter.test(currentTrack))) {
      skipped += 1;
      continue;
    }

    const state = colIndex.state >= 0 ? cols[colIndex.state] ?? "" : "";
    if (/^muted$/i.test(state)) {
      skipped += 1;
      continue;
    }

    const rawClipName = cols[colIndex.clip] ?? "";
    if (!rawClipName || isIgnorableClip(rawClipName)) {
      skipped += 1;
      continue;
    }

    const tcIn = colIndex.start >= 0 ? cols[colIndex.start] || null : null;
    const tcOut = colIndex.end >= 0 ? cols[colIndex.end] || null : null;
    const rawDuration = colIndex.duration >= 0 ? cols[colIndex.duration] || null : null;

    // Deduplicate stereo/multi-channel rows (CHANNEL 1, 2, 3...) for the same clip/timecode on the same track, regardless of order.
    const channel = colIndex.channel >= 0 ? Number(cols[colIndex.channel]) : 1;
    const event = colIndex.event >= 0 ? cols[colIndex.event] ?? "" : "";
    const cleanedTitle = cleanClipTitle(rawClipName);
    if (event || tcIn || tcOut) {
      const eventKey = tcIn && tcOut ? `${tcIn}|${tcOut}|${cleanedTitle.toLowerCase()}` : `${event}|${tcIn ?? ""}|${tcOut ?? ""}`;
      const channels = seenTrackEvents.get(eventKey);
      if (channels && !channels.has(channel)) {
        channels.add(channel);
        continue;
      }
      if (!channels) seenTrackEvents.set(eventKey, new Set([channel]));
    }

    const fps = options.fps ?? detectedFps ?? 24;
    let durationSeconds = parseCueDurationSeconds(rawDuration, fps);
    if ((durationSeconds === null || durationSeconds <= 0) && tcIn && tcOut) {
      const sIn = smpteToSeconds(tcIn, fps);
      const sOut = smpteToSeconds(tcOut, fps);
      if (sIn !== null && sOut !== null && sOut > sIn) {
        durationSeconds = Math.max(1, Math.round(sOut - sIn));
      }
    }

    if (!durationSeconds || durationSeconds <= 0) {
      skipped += 1;
      continue;
    }

    cues.push({
      cueNumber: String(cues.length + 1),
      cueTitle: cleanClipTitle(rawClipName).slice(0, 200),
      iswc: null,
      composer: null,
      publisherName: null,
      usageType: inferUsageFromContext(currentTrack, rawClipName),
      durationSeconds: Math.min(86_400, durationSeconds),
      declaredShare: null,
      timecodeIn: tcIn?.slice(0, 32) ?? null,
      timecodeOut: tcOut?.slice(0, 32) ?? null,
      trackName: currentTrack?.slice(0, 120) ?? null,
      rawClipName: rawClipName.slice(0, 260),
    });
  }

  return { sessionName, cues, skipped };
}

/**
 * Parses CMX 3600 EDL files (Avid Media Composer, Premiere Pro, DaVinci Resolve).
 * Keeps audio edits (`A`, `A1`, `A2`, `AA`, `AA/V`, `B`) and computes exact durations from record timecodes.
 */
export function parseEdl(
  content: string,
  options: { fps: number; trackFilter: TrackFilter | null },
): { title: string | null; cues: CueItem[]; skipped: number } {
  const lines = content.split(/\r?\n/);
  let title: string | null = null;
  const cues: CueItem[] = [];
  let skipped = 0;

  type PendingEvent = {
    reel: string;
    track: string;
    isAudio: boolean;
    recIn: string;
    recOut: string;
    durationSeconds: number;
    clipName: string | null;
  };
  let pending: PendingEvent | null = null;

  const flush = () => {
    if (!pending) return;
    if (!pending.isAudio) {
      skipped += 1;
      pending = null;
      return;
    }
    const rawName = pending.clipName ?? pending.reel;
    if (options.trackFilter && !options.trackFilter.test(pending.track)) {
      skipped += 1;
    } else if (!rawName || rawName === "BL" || isIgnorableClip(rawName) || pending.durationSeconds <= 0) {
      skipped += 1;
    } else {
      cues.push({
        cueNumber: String(cues.length + 1),
        cueTitle: cleanClipTitle(rawName).slice(0, 200),
        iswc: null,
        composer: null,
        publisherName: null,
        usageType: inferUsageFromContext(pending.track, rawName),
        durationSeconds: Math.min(86_400, pending.durationSeconds),
        declaredShare: null,
        timecodeIn: pending.recIn.slice(0, 32),
        timecodeOut: pending.recOut.slice(0, 32),
        trackName: pending.track.slice(0, 120),
        rawClipName: rawName.slice(0, 260),
      });
    }
    pending = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const titleMatch = /^TITLE:\s*(.+)$/i.exec(line);
    if (titleMatch) {
      title = titleMatch[1]!.trim();
      continue;
    }

    // CMX 3600 event line: 001  AX       AA   C        00:00:00:00 00:00:45:00 01:00:00:00 01:00:45:00
    const eventMatch =
      /^(\d{3,4})\s+(\S+)\s+(\S+)\s+\S+(?:\s+\d+)?\s+(\d{2}:\d{2}:\d{2}[:;]\d{2})\s+(\d{2}:\d{2}:\d{2}[:;]\d{2})\s+(\d{2}:\d{2}:\d{2}[:;]\d{2})\s+(\d{2}:\d{2}:\d{2}[:;]\d{2})/.exec(
        line,
      );
    if (eventMatch) {
      flush();
      const reel = eventMatch[2]!;
      const track = eventMatch[3]!.toUpperCase();
      const recIn = eventMatch[6]!;
      const recOut = eventMatch[7]!;
      const isAudio = /[AB]/.test(track);

      // Keep `NONE` pending in case a following `AUD  3  4` line declares audio tracks A3+.
      if (!isAudio && track !== "NONE") {
        skipped += 1;
        continue;
      }

      const sIn = smpteToSeconds(recIn, options.fps);
      const sOut = smpteToSeconds(recOut, options.fps);
      const durationSeconds = sIn !== null && sOut !== null && sOut > sIn ? Math.max(1, Math.round(sOut - sIn)) : 0;
      pending = { reel, track, isAudio, recIn, recOut, durationSeconds, clipName: null };
      continue;
    }

    if (pending) {
      const audMatch = /^AUD\s+([\d\s]+)$/i.exec(line);
      if (audMatch) {
        const channels = audMatch[1]!.trim().split(/\s+/).map((n) => `A${n}`);
        if (channels.length > 0) {
          pending.isAudio = true;
          pending.track = pending.track === "NONE" ? channels.join("/") : `${pending.track}/${channels.join("/")}`;
        }
        continue;
      }
      const clipMatch = /^\*\s*(?:FROM\s+)?(?:AUDIO\s+)?CLIP\s+NAME:\s*(.+)$/i.exec(line);
      if (clipMatch) {
        pending.clipName = clipMatch[1]!.trim();
      }
    }
  }
  flush();

  return { title, cues, skipped };
}

function xmlAttr(tag: string, name: string): string | null {
  const m = new RegExp(`\\b${name}="([^"]*)"`, "i").exec(tag);
  return m ? decodeXmlEntities(m[1]!) : null;
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (whole, hex: string) => {
      const point = parseInt(hex, 16);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
    })
    .replace(/&#(\d+);/g, (whole, dec: string) => {
      const point = parseInt(dec, 10);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** First `<name>` after the first `<sequence>` (Premiere). */
function sequenceName(content: string): RegExpExecArray | null {
  const start = content.search(/<sequence[\s>]/i);
  if (start < 0) return null;
  const nameRegex = /<name>([^<]+)<\/name>/gi;
  nameRegex.lastIndex = start;
  return nameRegex.exec(content);
}

/**
 * Parses Final Cut Pro XML (`.fcpxml`) and Premiere Pro XMEML (`.xml`) audio/music clips.
 */
export function parseFcpxml(
  content: string,
  options: { fps: number; trackFilter: TrackFilter | null },
): { title: string | null; cues: CueItem[]; skipped: number } {
  const cues: CueItem[] = [];
  let skipped = 0;

  const projectMatch = /<project\b[^<>]*\bname="([^"<]+)"/i.exec(content) ?? sequenceName(content);
  const title = projectMatch ? decodeXmlEntities(projectMatch[1]!.trim()) : null;

  const isXmeml = /<xmeml\b/i.test(content);

  // 1) FCPXML <asset-clip ...> and <audio ...>
  if (!isXmeml) {
    const fcpxmlRegex = /<(asset-clip|audio)\b([^<>]*)>/gi;
    let match: RegExpExecArray | null;
    while ((match = fcpxmlRegex.exec(content)) !== null) {
      const tagType = match[1]!.toLowerCase();
      const attrs = match[2] ?? "";
      const enabled = xmlAttr(attrs, "enabled");
      if (enabled === "0" || /^false$/i.test(enabled ?? "")) {
        skipped += 1;
        continue;
      }
      const name = xmlAttr(attrs, "name");
      const role = xmlAttr(attrs, "audioRole") ?? xmlAttr(attrs, "role") ?? (tagType === "audio" ? "audio" : null);
      const durationRaw = xmlAttr(attrs, "duration");
      const offsetRaw = xmlAttr(attrs, "offset");

      if (options.trackFilter) {
        if (!role || !options.trackFilter.test(role)) {
          skipped += 1;
          continue;
        }
      } else if (tagType === "asset-clip" && (!role || !/(music|musique|audio|score|song|soundtrack)/i.test(role))) {
        // For <asset-clip>, require an explicit audio/music role so video-only clips are never pulled in.
        skipped += 1;
        continue;
      }
      if (!name || isIgnorableClip(name)) {
        skipped += 1;
        continue;
      }
      const durationSeconds = parseCueDurationSeconds(durationRaw, options.fps);
      if (!durationSeconds || durationSeconds <= 0) {
        skipped += 1;
        continue;
      }

      cues.push({
        cueNumber: String(cues.length + 1),
        cueTitle: cleanClipTitle(name).slice(0, 200),
        iswc: null,
        composer: null,
        publisherName: null,
        usageType: inferUsageFromContext(role, name),
        durationSeconds: Math.min(86_400, durationSeconds),
        declaredShare: null,
        timecodeIn: offsetRaw?.slice(0, 32) ?? null,
        timecodeOut: null,
        trackName: role?.slice(0, 120) ?? null,
        rawClipName: name.slice(0, 260),
      });
    }
  }

  // 2) Premiere Pro XMEML <audio> ... <track> ... <clipitem> blocks
  if (isXmeml) {
    type XmemlPiece = { rawName: string; trackName: string; start: number; end: number };
    const pieces: XmemlPiece[] = [];
    for (const audio of xmlElements(content, "audio")) {
      if (audio.selfClosing || !/<clipitem[\s>]/i.test(audio.body)) continue;
      const tracks = [...xmlElements(audio.body, "track")];
      const trackBlocks = tracks.length > 0 ? tracks.map((t, idx) => ({ body: t.body, index: idx + 1 })) : [{ body: audio.body, index: 0 }];
      for (const trackBlock of trackBlocks) {
        const trackOwn = stripXmlElements(stripXmlElements(trackBlock.body, "clipitem"), "transitionitem");
        if (/<enabled>\s*false\s*<\/enabled>/i.test(trackOwn)) {
          skipped += [...xmlElements(trackBlock.body, "clipitem")].length;
          continue;
        }
        const trackNameTag = /<name>([^<]+)<\/name>/i.exec(trackOwn);
        const trackLabel = trackNameTag
          ? decodeXmlEntities(trackNameTag[1]!.trim())
          : trackBlock.index > 0
            ? `A${trackBlock.index}`
            : "audio";
        for (const { body } of xmlElements(trackBlock.body, "clipitem")) {
          if (options.trackFilter && !options.trackFilter.test(trackLabel)) {
            skipped += 1;
            continue;
          }
          const clipOwn = stripXmlElements(stripXmlElements(body, "filter"), "file");
          if (/<enabled>\s*false\s*<\/enabled>/i.test(clipOwn)) {
            skipped += 1;
            continue;
          }
          const nameMatch = /<name>([^<]+)<\/name>/i.exec(clipOwn);
          const startMatch = /<start>(-?\d+)<\/start>/i.exec(clipOwn);
          const endMatch = /<end>(-?\d+)<\/end>/i.exec(clipOwn);
          const inMatch = /<in>(-?\d+)<\/in>/i.exec(clipOwn);
          const outMatch = /<out>(-?\d+)<\/out>/i.exec(clipOwn);
          const tbMatch = /<timebase>(\d+)<\/timebase>/i.exec(clipOwn) ?? /<timebase>(\d+)<\/timebase>/i.exec(body);
          const rawName = nameMatch ? decodeXmlEntities(nameMatch[1]!.trim()) : "";
          if (!rawName || isIgnorableClip(rawName)) {
            skipped += 1;
            continue;
          }
          const tb = Math.max(1, tbMatch ? Number(tbMatch[1]) : options.fps);
          const startF = startMatch ? Number(startMatch[1]) : -1;
          const endF = endMatch ? Number(endMatch[1]) : -1;
          const inF = inMatch ? Number(inMatch[1]) : -1;
          const outF = outMatch ? Number(outMatch[1]) : -1;
          let startSec: number;
          let endSec: number;
          if (startF >= 0 && endF > startF) {
            startSec = startF / tb;
            endSec = endF / tb;
          } else if (inF >= 0 && outF > inF) {
            // Crossfaded clips use `-1` for `<start>` or `<end>`; fall back to source `<in>`/`<out>` duration.
            const duration = (outF - inF) / tb;
            startSec = startF >= 0 ? startF / tb : endF >= 0 ? Math.max(0, endF / tb - duration) : inF / tb;
            endSec = startSec + duration;
          } else {
            skipped += 1;
            continue;
          }
          pieces.push({ rawName, trackName: trackLabel, start: startSec, end: endSec });
        }
      }
    }
    const stripChannel = (name: string) => name.toLowerCase().replace(/\.(?:l|r|c|ls|rs|lfe|a\d+)(?=\.[a-z0-9]+$|$)/, "");
    const merged = mergePieces(pieces, (p) => stripChannel(p.rawName), 1);
    for (const piece of merged) {
      const durationSeconds = Math.max(1, Math.round(piece.end - piece.start));
      cues.push({
        cueNumber: String(cues.length + 1),
        cueTitle: cleanClipTitle(piece.rawName).slice(0, 200),
        iswc: null,
        composer: null,
        publisherName: null,
        usageType: inferUsageFromContext(piece.trackName, piece.rawName),
        durationSeconds: Math.min(86_400, durationSeconds),
        declaredShare: null,
        timecodeIn: null,
        timecodeOut: null,
        trackName: piece.trackName.slice(0, 120),
        rawClipName: piece.rawName.slice(0, 260),
      });
    }
  }

  return { title, cues, skipped };
}

/** RFC-4180 aware CSV/TSV parser supporting comma, semicolon, and tab delimiters. */
export function parseDelimitedTable(content: string): { headers: string[]; rows: Record<string, string>[] } {
  const cleaned = content.replace(/^\uFEFF/, "");
  const headerStart = cleaned.replace(/^(?:[ \t]*\r?\n)+/, "");
  // Extract first logical header record outside quotes so quoted commas/newlines don't confuse delimiter detection.
  let unquotedHeader = "";
  let inQ = false;
  for (let i = 0; i < headerStart.length; i += 1) {
    const ch = headerStart[i]!;
    if (inQ) {
      if (ch === '"' && headerStart[i + 1] === '"') i += 1;
      else if (ch === '"') inQ = false;
    } else if (ch === '"') {
      inQ = true;
    } else if (ch === "\n" || ch === "\r") {
      break;
    } else {
      unquotedHeader += ch;
    }
  }
  const counts = {
    "\t": (unquotedHeader.match(/\t/g) ?? []).length,
    ";": (unquotedHeader.match(/;/g) ?? []).length,
    ",": (unquotedHeader.match(/,/g) ?? []).length,
  };
  const delimiter = counts["\t"] >= counts[";"] && counts["\t"] >= counts[","] && counts["\t"] > 0
    ? "\t"
    : counts[";"] > counts[","]
      ? ";"
      : ",";

  const matrix: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (inQuotes) {
      if (ch === '"' && cleaned[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"' && field.trim() === "") {
      inQuotes = true;
      field = "";
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && cleaned[i + 1] === "\n") i += 1;
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) matrix.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((cell) => cell.length > 0)) matrix.push(row);

  if (matrix.length === 0) return { headers: [], rows: [] };
  const headers = matrix[0]!;
  const rows = matrix.slice(1).map((cells) => {
    const obj: Record<string, string> = {};
    for (let i = 0; i < headers.length; i += 1) {
      obj[headers[i]!] = cells[i] ?? "";
    }
    return obj;
  });
  return { headers, rows };
}

function findHeader(headers: readonly string[], candidates: readonly string[]): string | null {
  const byNorm = new Map(headers.map((h) => [normalizeText(h), h]));
  for (const c of candidates) {
    if (byNorm.has(c)) return byNorm.get(c)!;
  }
  return null;
}

/**
 * Parses DaVinci Resolve Edit Index / Marker CSV, Reaper Region CSV, or existing cue sheet CSV/TSV files.
 */
export function parseCueCsv(
  content: string,
  options: { fps: number; trackFilter: TrackFilter | null },
): { cues: CueItem[]; skipped: number } {
  const { headers, rows } = parseDelimitedTable(content);
  const titleCol = findHeader(headers, [
    "cue title",
    "titre de l oeuvre",
    "titre de loeuvre",
    "titre",
    "title",
    "clip name",
    "name",
    "nom",
    "notes",
    "marker name",
  ]);
  const durationCol = findHeader(headers, ["duration", "duree", "duree sec", "duration sec", "duration seconds", "length", "record duration"]);
  const inCol = findHeader(headers, ["record in", "timecode in", "start", "start time", "tc in", "in"]);
  const outCol = findHeader(headers, ["record out", "timecode out", "end", "end time", "tc out", "out"]);
  const trackCol = findHeader(headers, ["track", "piste", "v", "audio track", "role"]);
  const composerCol = findHeader(headers, ["composer", "compositeur", "compositeur auteur", "writer", "composer writer", "auteur"]);
  const publisherCol = findHeader(headers, ["publisher", "editeur", "publisher name"]);
  const iswcCol = findHeader(headers, ["iswc"]);
  const usageCol = findHeader(headers, ["usage", "usage code", "usage type", "code utilisation", "code", "use"]);

  const cues: CueItem[] = [];
  let skipped = 0;

  for (const r of rows) {
    const track = trackCol ? r[trackCol] || null : null;
    // In Resolve Edit Index, pure video rows have track starting with `V` (e.g. V1, V2).
    if (track && /^V\d*$/i.test(track.trim())) {
      skipped += 1;
      continue;
    }
    if (options.trackFilter && (!track || !options.trackFilter.test(track))) {
      skipped += 1;
      continue;
    }

    const rawTitle = titleCol ? r[titleCol] ?? "" : "";
    if (!rawTitle || isIgnorableClip(rawTitle)) {
      skipped += 1;
      continue;
    }

    const tcIn = inCol ? r[inCol] || null : null;
    const tcOut = outCol ? r[outCol] || null : null;
    let durationSeconds = durationCol ? parseCueDurationSeconds(r[durationCol], options.fps) : null;
    if ((durationSeconds === null || durationSeconds <= 0) && tcIn && tcOut) {
      const sIn = parseTimelinePositionSeconds(tcIn, options.fps);
      const sOut = parseTimelinePositionSeconds(tcOut, options.fps);
      if (sIn !== null && sOut !== null && sOut > sIn) {
        durationSeconds = Math.max(1, Math.round(sOut - sIn));
      }
    }
    if (!durationSeconds || durationSeconds <= 0) {
      skipped += 1;
      continue;
    }

    cues.push({
      cueNumber: String(cues.length + 1),
      cueTitle: cleanClipTitle(rawTitle).slice(0, 200),
      iswc: iswcCol ? normalizeIswc(r[iswcCol]) : null,
      composer: composerCol && r[composerCol] ? r[composerCol]!.slice(0, 200) : null,
      publisherName: publisherCol && r[publisherCol] ? r[publisherCol]!.slice(0, 200) : null,
      usageType: usageCol && r[usageCol] ? normalizeCueUsageType(r[usageCol]) : inferUsageFromContext(track, rawTitle),
      durationSeconds: Math.min(86_400, durationSeconds),
      declaredShare: null,
      timecodeIn: tcIn?.slice(0, 32) ?? null,
      timecodeOut: tcOut?.slice(0, 32) ?? null,
      trackName: track?.slice(0, 120) ?? null,
      rawClipName: rawTitle.slice(0, 260),
    });
  }

  return { cues, skipped };
}

/** Deterministic extraction entry point for Pro Tools `.txt`, EDL, FCPXML/Premiere XML, and Resolve/Reaper CSV. */
export function extractCueSheet(content: string, options: ExtractCueOptions = {}): ExtractCueResult {
  if (options.format !== undefined && !SUPPORTED_CUE_FORMATS.includes(options.format)) {
    throw new Error(`Invalid format "${String(options.format)}". Expected: ${SUPPORTED_CUE_FORMATS.join(", ")}.`);
  }
  const format = options.format && options.format !== "auto" ? options.format : detectCueFormat(content, options.filename);
  const fps = options.fps ?? 24;
  const trackFilter = options.trackFilter ?? null;

  let detectedTitle: string | null = null;
  let cues: CueItem[] = [];
  let skippedEntries = 0;

  if (format === "protools") {
    const res = parseProToolsSessionText(content, { fps: options.fps, trackFilter });
    detectedTitle = res.sessionName;
    cues = res.cues;
    skippedEntries = res.skipped;
  } else if (format === "edl") {
    const res = parseEdl(content, { fps, trackFilter });
    detectedTitle = res.title;
    cues = res.cues;
    skippedEntries = res.skipped;
  } else if (format === "fcpxml") {
    const res = parseFcpxml(content, { fps, trackFilter });
    detectedTitle = res.title;
    cues = res.cues;
    skippedEntries = res.skipped;
  } else {
    const res = parseCueCsv(content, { fps, trackFilter });
    cues = res.cues;
    skippedEntries = res.skipped;
  }

  const totalDurationSeconds = cues.reduce((sum, cue) => sum + cue.durationSeconds, 0);

  return {
    format,
    document: {
      productionTitle: (options.productionTitle?.trim() || detectedTitle || "").slice(0, 200),
      episodeTitle: options.episodeTitle?.trim().slice(0, 200) || null,
      episodeNumber: options.episodeNumber?.trim().slice(0, 40) || null,
      broadcaster: options.broadcaster?.trim().slice(0, 120) || null,
      airDate: options.airDate ?? null,
      territory: (options.territory ?? "CA").trim().toUpperCase().slice(0, 8) || "CA",
      socanSubmittedOn: null,
      sourceFormat: format,
      cues,
    },
    stats: {
      extractedCues: cues.length,
      skippedEntries,
      totalDurationSeconds,
    },
  };
}
