import type { CueUsageType } from "../types.js";

export function normalizeText(value: string): string {
  return value
    .replace(/[œŒ]/g, "oe")
    .replace(/[æÆ]/g, "ae")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Normalizes an ISWC into canonical `T-NNN.NNN.NNN-C` form, or returns null if invalid. */
export function normalizeIswc(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.toUpperCase().replace(/[^T0-9]/g, "");
  const match = /^T?(\d{3})(\d{3})(\d{3})(\d)$/.exec(digits);
  if (!match) return null;
  return `T-${match[1]}.${match[2]}.${match[3]}-${match[4]}`;
}

export function parseIsoDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const check = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== iso) return null;
  return iso;
}

/** Converts SMPTE timecode `HH:MM:SS:FF` (or `HH:MM:SS;FF` drop-frame, or `HH:MM:SS.fff`) to fractional seconds at `fps`. */
export function smpteToSeconds(tc: string, fps = 24): number | null {
  const match = /^(\d{1,2}):(\d{1,2}):(\d{1,2})([:;.])(\d{1,3})$/.exec(tc.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const sep = match[4]!;
  const subText = match[5]!;
  const sub = Number(subText);
  if (minutes >= 60 || seconds >= 60) return null;
  if (sep === ".") {
    // Support 1-3 fractional digits (`.5`, `.50`, `.500`).
    return hours * 3600 + minutes * 60 + seconds + sub / 10 ** subText.length;
  }
  if (sep === ";") {
    // SMPTE drop-frame (29.97 / 59.94): 2 (or 4) frame numbers dropped per minute except every 10th minute.
    const nominal = fps > 45 ? 60 : 30;
    const dropPerMin = nominal === 60 ? 4 : 2;
    const totalMinutes = hours * 60 + minutes;
    const dropped = dropPerMin * (totalMinutes - Math.floor(totalMinutes / 10));
    const totalFrames = (hours * 3600 + minutes * 60 + seconds) * nominal + sub - dropped;
    const exactRate = nominal === 60 ? 60_000 / 1001 : 30_000 / 1001;
    return totalFrames / exactRate;
  }
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 24;
  return hours * 3600 + minutes * 60 + seconds + sub / Math.max(1, safeFps);
}

/** Parses duration strings (`MM:SS`, `HH:MM:SS`, `HH:MM:SS:FF`, `1m30s`, `45`, `45s`, `1080/24s`) into whole seconds. */
export function parseCueDurationSeconds(value: string | null | undefined, fps = 24): number | null {
  if (!value) return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;

  // FCPXML rational seconds: "1080/24s" or "1500/30000s"
  const rational = /^(\d+)\s*\/\s*(\d+)s$/.exec(trimmed);
  if (rational) {
    const num = Number(rational[1]);
    const den = Number(rational[2]);
    if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return null;
    if (num === 0) return 0;
    return Math.max(1, Math.round(num / den));
  }

  // SMPTE timecode HH:MM:SS:FF or HH:MM:SS;FF or HH:MM:SS.mmm
  const smpte = smpteToSeconds(trimmed, fps);
  if (smpte !== null) {
    return smpte > 0 ? Math.max(1, Math.round(smpte)) : 0;
  }

  // HH:MM:SS
  const hms = /^(\d{1,2}):(\d{1,2}):(\d{1,2})$/.exec(trimmed);
  if (hms) {
    const hours = Number(hms[1]);
    const minutes = Number(hms[2]);
    const seconds = Number(hms[3]);
    if (minutes >= 60 || seconds >= 60) return null;
    return hours * 3600 + minutes * 60 + seconds;
  }

  // MM:SS or MM:SS.fff (e.g. Reaper Region CSV `0:15.500`)
  const ms = /^(\d{1,3}):(\d{1,2})(?:\.(\d{1,3}))?$/.exec(trimmed);
  if (ms) {
    const minutes = Number(ms[1]);
    const seconds = Number(ms[2]);
    if (seconds >= 60) return null;
    const frac = ms[3] ? Number(ms[3]) / 10 ** ms[3].length : 0;
    const total = minutes * 60 + seconds + frac;
    return total > 0 ? Math.max(1, Math.round(total)) : 0;
  }

  // Human notation: "1m30s", "2m 05s", "2m"
  const humanMin = /^(\d+)\s*m(?:in)?(?:\s*(\d+)\s*s(?:ec)?)?$/.exec(trimmed);
  if (humanMin) {
    return Number(humanMin[1]) * 60 + (humanMin[2] ? Number(humanMin[2]) : 0);
  }

  // Plain seconds: "45", "45s", "45.4s", "45 sec"
  const plainSec = /^(\d+(?:[.,]\d+)?)\s*(?:s|sec|secs|second|seconds|seconde|secondes)?$/.exec(trimmed);
  if (plainSec) {
    const num = Number(plainSec[1]!.replace(",", "."));
    if (!Number.isFinite(num) || num < 0 || num > 86_400) return null;
    return num > 0 ? Math.max(1, Math.round(num)) : 0;
  }

  return null;
}

/** Parses timeline positions (`HH:MM:SS:FF`, `HH:MM:SS`, `MM:SS`, `M:SS.mmm`, `12.5s`) into fractional seconds. */
export function parseTimelinePositionSeconds(value: string | null | undefined, fps = 24): number | null {
  if (!value) return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  const smpte = smpteToSeconds(trimmed, fps);
  if (smpte !== null) return smpte;
  const hms = /^(\d{1,2}):(\d{1,2}):(\d{1,2})$/.exec(trimmed);
  if (hms) {
    const hours = Number(hms[1]);
    const minutes = Number(hms[2]);
    const seconds = Number(hms[3]);
    if (minutes >= 60 || seconds >= 60) return null;
    return hours * 3600 + minutes * 60 + seconds;
  }
  const ms = /^(\d{1,3}):(\d{1,2})(?:\.(\d{1,3}))?$/.exec(trimmed);
  if (ms) {
    const minutes = Number(ms[1]);
    const seconds = Number(ms[2]);
    if (seconds >= 60) return null;
    const frac = ms[3] ? Number(ms[3]) / 10 ** ms[3].length : 0;
    return minutes * 60 + seconds + frac;
  }
  const plainSec = /^(\d+(?:[.,]\d+)?)\s*(?:s|sec|secs)?$/.exec(trimmed);
  if (plainSec) {
    const num = Number(plainSec[1]!.replace(",", "."));
    if (Number.isFinite(num) && num >= 0 && num <= 86_400 * 10) return num;
  }
  return null;
}

export function formatCueDuration(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

const EXACT_USAGE_MAP: Record<string, CueUsageType> = {
  mt: "main_title",
  "main title": "main_title",
  "main theme": "main_title",
  "opening title": "main_title",
  "opening theme": "main_title",
  "generique debut": "main_title",
  "generique d ouverture": "main_title",
  "theme d ouverture": "main_title",
  theme: "main_title",

  et: "end_title",
  "end title": "end_title",
  "end credits": "end_title",
  "closing title": "end_title",
  "closing theme": "end_title",
  "generique fin": "end_title",
  "generique de fin": "end_title",

  vv: "visual_vocal",
  fv: "visual_vocal",
  "visual vocal": "visual_vocal",
  "feature vocal": "visual_vocal",
  "visuel vocal": "visual_vocal",

  vi: "visual_instrumental",
  fi: "visual_instrumental",
  "visual instrumental": "visual_instrumental",
  "feature instrumental": "visual_instrumental",
  "visuel instrumental": "visual_instrumental",
  visual: "visual_instrumental",
  visuel: "visual_instrumental",

  bv: "background_vocal",
  "background vocal": "background_vocal",
  "bkg vocal": "background_vocal",
  "bg vocal": "background_vocal",
  "fond vocal": "background_vocal",

  bi: "background_instrumental",
  "background instrumental": "background_instrumental",
  "bkg instrumental": "background_instrumental",
  "bg instrumental": "background_instrumental",
  "fond instrumental": "background_instrumental",
  background: "background_instrumental",
  score: "background_instrumental",
  underscore: "background_instrumental",

  lt: "logo_bumper",
  lo: "logo_bumper",
  id: "logo_bumper",
  logo: "logo_bumper",
  bumper: "logo_bumper",
  sting: "logo_bumper",
  stinger: "logo_bumper",
  indicatif: "logo_bumper",
  jingle: "logo_bumper",
};

export function normalizeCueUsageType(raw: string | null | undefined): CueUsageType {
  if (!raw) return "background_instrumental";
  const norm = normalizeText(raw.replace(/[-/_().]/g, " "));
  if (!norm) return "background_instrumental";

  const exact = Object.hasOwn(EXACT_USAGE_MAP, norm) ? EXACT_USAGE_MAP[norm] : undefined;
  if (exact) return exact;

  if (norm.includes("main title") || norm.includes("opening") || norm.includes("ouverture") || norm.includes("generique debut")) {
    return "main_title";
  }
  if (norm.includes("end title") || norm.includes("closing") || norm.includes("generique fin") || norm.includes("generique de fin")) {
    return "end_title";
  }
  if ((norm.includes("visual") || norm.includes("visuel") || norm.includes("feature")) && norm.includes("vocal")) {
    return "visual_vocal";
  }
  if (norm.includes("visual") || norm.includes("visuel") || norm.includes("feature")) {
    return "visual_instrumental";
  }
  if ((norm.includes("background") || norm.includes("fond") || norm.includes("bkg")) && norm.includes("vocal")) {
    return "background_vocal";
  }
  if (norm.includes("background") || norm.includes("fond") || norm.includes("bkg") || norm.includes("underscore") || norm.includes("score")) {
    return "background_instrumental";
  }
  if (norm.includes("logo") || norm.includes("bumper") || norm.includes("sting") || norm.includes("indicatif")) {
    return "logo_bumper";
  }
  return "other";
}

/**
 * Light deterministic cleanup of raw NLE clip filenames while preserving the original in `rawClipName`.
 * Example: `M04_Chanson_De_Nuit_FINAL_v3_48k.wav-01` -> `Chanson De Nuit`.
 * Never invents composers, ISWCs, or publisher names.
 */
export function cleanClipTitle(rawClipName: string): string {
  // No real clip name is longer, and the cleanup below slows down on very long ones.
  let s = rawClipName.trim().slice(0, 500);
  // Strip audio/video file extensions + Pro Tools region suffixes like `.wav-01`, `.L`, `.R`, `.new.01`
  s = s.replace(/\.(?:wav|bwf|aif|aiff|aifc|mp3|m4a|flac|mov|mp4|mxf)(?:[-._]\d+)?$/i, "");
  s = s.replace(/(?:[-._](?:new|copy|fade|xfade|st|lr|l|r|\d{2}))+$/i, "");
  // Strip leading cue codes like `M01_`, `1M2 - `, `CUE03_`
  s = s.replace(/^(?:cue\s*\d+|\d*m\d+[a-z]?|mx\d+)\s*[-_:\s]+/i, "");
  // Strip trailing technical markers (`_FINAL`, `_v2`, `_48k`, `_24bit`, `_MIX`, `_STEM`, `_MASTER`)
  s = s.replace(/(?:[\s_-]+(?:final|v\d+|rev\d+|48k|44k|24bit|16bit|mix\d*[a-z]?|stem|master|full|inst|instrumental|edit))+$/i, "");
  s = s.replace(/[_]+/g, " ").replace(/\s+/g, " ").trim();
  return s || rawClipName.trim().slice(0, 500);
}
