/** Control characters and direction marks: they can erase, move or reverse what a terminal shows. */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/** Makes text from a file, a server or another person safe to show on ONE line of a terminal. */
export function printable(value: string): string {
  return value.replace(UNPRINTABLE, "\uFFFD");
}

/** Decodes UTF-8 strictly, falling back to Windows-1252 (common in Québec/Excel/legacy exports). */
export function decodeText(buffer: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder("windows-1252").decode(buffer);
  }
}

/** Today's date in the local timezone (`YYYY-MM-DD`), not UTC (evening shows in Québec must not roll to tomorrow). */
export function localIsoDate(now = new Date()): string {
  const year = String(now.getFullYear()).padStart(4, "0");
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
