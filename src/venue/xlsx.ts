import { posix } from "node:path";
import { inflateRawSync } from "node:zlib";
import { xmlElements } from "../safety/xml.js";

/*
 * Zero-dependency `.xlsx` reader using Node's built-in `node:zlib` (same zip-bomb-guarded model as Palindrom).
 * Reads the first visible worksheet into `{ headers, rows }` entirely in memory.
 */

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;
const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;
const MAX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
/** Excel's own limit (column XFD). */
const MAX_COLUMNS = 16_384;
/** Rows × columns, empty cells included. */
const MAX_CELLS = 10_000_000;

type ZipEntryMeta = {
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
};

function normalizeZipPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^\.\//, "");
}

function readZip64Extra(
  extra: Buffer,
  needUncompressed: boolean,
  needCompressed: boolean,
  needOffset: boolean,
): { uncompressedSize?: number; compressedSize?: number; localHeaderOffset?: number } {
  let at = 0;
  while (at + 4 <= extra.length) {
    const id = extra.readUInt16LE(at);
    const size = extra.readUInt16LE(at + 2);
    const end = at + 4 + size;
    if (end > extra.length) break;
    if (id === 0x0001) {
      let pos = at + 4;
      const out: { uncompressedSize?: number; compressedSize?: number; localHeaderOffset?: number } = {};
      if (needUncompressed && pos + 8 <= end) {
        out.uncompressedSize = Number(extra.readBigUInt64LE(pos));
        pos += 8;
      }
      if (needCompressed && pos + 8 <= end) {
        out.compressedSize = Number(extra.readBigUInt64LE(pos));
        pos += 8;
      }
      if (needOffset && pos + 8 <= end) {
        out.localHeaderOffset = Number(extra.readBigUInt64LE(pos));
      }
      return out;
    }
    at = end;
  }
  return {};
}

function openZipArchive(buffer: Buffer): { readEntry(name: string): Buffer | undefined } {
  const minPos = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minPos; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD_SIGNATURE && buffer.readUInt16LE(i + 20) === buffer.length - (i + 22)) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error("Invalid .xlsx archive.");

  let entryCount = buffer.readUInt16LE(eocdOffset + 10);
  let centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (entryCount === UINT16_MAX || centralDirOffset === UINT32_MAX) {
    const locatorOffset = eocdOffset - 20;
    if (locatorOffset < 0 || buffer.readUInt32LE(locatorOffset) !== ZIP64_EOCD_LOCATOR_SIGNATURE) {
      throw new Error("Invalid .xlsx ZIP64 locator.");
    }
    const zip64Offset = Number(buffer.readBigUInt64LE(locatorOffset + 8));
    if (zip64Offset < 0 || zip64Offset + 56 > buffer.length || buffer.readUInt32LE(zip64Offset) !== ZIP64_EOCD_SIGNATURE) {
      throw new Error("Invalid .xlsx ZIP64 end of central directory.");
    }
    entryCount = Number(buffer.readBigUInt64LE(zip64Offset + 32));
    centralDirOffset = Number(buffer.readBigUInt64LE(zip64Offset + 48));
  }

  const index = new Map<string, ZipEntryMeta>();

  let offset = centralDirOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error("Invalid .xlsx central directory.");
    }
    const method = buffer.readUInt16LE(offset + 10);
    let compressedSize = buffer.readUInt32LE(offset + 20);
    let uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    let localHeaderOffset = buffer.readUInt32LE(offset + 42);

    if (offset + 46 + nameLen + extraLen > buffer.length) throw new Error("Invalid .xlsx entry.");
    if (compressedSize === UINT32_MAX || uncompressedSize === UINT32_MAX || localHeaderOffset === UINT32_MAX) {
      const extra = buffer.subarray(offset + 46 + nameLen, offset + 46 + nameLen + extraLen);
      const z64 = readZip64Extra(
        extra,
        uncompressedSize === UINT32_MAX,
        compressedSize === UINT32_MAX,
        localHeaderOffset === UINT32_MAX,
      );
      uncompressedSize = z64.uncompressedSize ?? uncompressedSize;
      compressedSize = z64.compressedSize ?? compressedSize;
      localHeaderOffset = z64.localHeaderOffset ?? localHeaderOffset;
    }
    const name = normalizeZipPath(buffer.subarray(offset + 46, offset + 46 + nameLen).toString("utf8"));
    offset += 46 + nameLen + extraLen + commentLen;
    if (!name.endsWith("/")) {
      index.set(name, { method, compressedSize, uncompressedSize, localHeaderOffset });
    }
  }

  let totalInflated = 0;
  const cache = new Map<string, Buffer>();

  return {
    readEntry(requestedName: string): Buffer | undefined {
      const name = normalizeZipPath(requestedName);
      const cached = cache.get(name);
      if (cached) return cached;
      const entry = index.get(name);
      if (!entry || (entry.method !== 0 && entry.method !== 8)) return undefined;
      if (
        entry.localHeaderOffset + 30 > buffer.length ||
        buffer.readUInt32LE(entry.localHeaderOffset) !== LOCAL_FILE_SIGNATURE
      ) {
        throw new Error("Invalid .xlsx local file header.");
      }
      const localNameLen = buffer.readUInt16LE(entry.localHeaderOffset + 26);
      const localExtraLen = buffer.readUInt16LE(entry.localHeaderOffset + 28);
      const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
      const dataEnd = dataStart + entry.compressedSize;
      if (dataEnd > buffer.length) throw new Error("Truncated .xlsx entry.");

      const remaining = MAX_UNCOMPRESSED_BYTES - totalInflated;
      if (entry.uncompressedSize > remaining) throw new Error(".xlsx file exceeds maximum safe uncompressed size.");

      const rawData = buffer.subarray(dataStart, dataEnd);
      const inflated = entry.method === 0 ? rawData : inflateRawSync(rawData, { maxOutputLength: remaining });
      totalInflated += inflated.length;
      if (totalInflated > MAX_UNCOMPRESSED_BYTES) throw new Error(".xlsx file exceeds maximum safe uncompressed size.");
      cache.set(name, inflated);
      return inflated;
    },
  };
}

function decodeXmlEntities(input: string): string {
  return input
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

/** Text of a cell or shared string, in one or several `<t>`. */
function joinText(xml: string): string {
  let text = "";
  for (const { body } of xmlElements(xml, "t")) text += decodeXmlEntities(body);
  return text;
}

/** Cells point here by position: one string missed would move every value after it to another line. */
function parseSharedStrings(xml: string | undefined): string[] {
  if (!xml) return [];
  const strings: string[] = [];
  for (const { body } of xmlElements(xml, "si")) {
    // Without the phonetic hints (`<rPh>`), always after the text.
    const phonetic = body.search(/<rPh[\s>]/);
    strings.push(joinText(phonetic < 0 ? body : body.slice(0, phonetic)));
  }
  return strings;
}

const BUILTIN_DATE_FMT_IDS = new Set([14, 15, 16, 17, 22]);
const BUILTIN_TIME_FMT_IDS = new Set([18, 19, 20, 21, 45, 46, 47]);

function parseTemporalStyleIndices(stylesXml: string | undefined): { dateStyles: Set<number>; timeStyles: Set<number> } {
  const dateStyles = new Set<number>();
  const timeStyles = new Set<number>();
  if (!stylesXml) return { dateStyles, timeStyles };

  const customDateFmtIds = new Set<number>();
  const customTimeFmtIds = new Set<number>();
  const numFmtRe = /<numFmt\b([^<>]*)>/g;
  let m: RegExpExecArray | null;
  while ((m = numFmtRe.exec(stylesXml)) !== null) {
    const attrs = m[1]!;
    const idMatch = /\bnumFmtId="(\d+)"/.exec(attrs);
    const codeMatch = /\bformatCode="([^"]*)"/.exec(attrs);
    if (!idMatch || !codeMatch) continue;
    const rawCode = decodeXmlEntities(codeMatch[1]!).toLowerCase();
    // Elapsed-hour durations (`[h]:mm`) are not dates or clock times.
    if (/\[h+\]/.test(rawCode)) continue;
    // Strip quoted text, bracketed colors/locales/currencies (`[Red]`, `[$CAD-C0C]`), and escaped/spacing/repeat literals.
    const code = rawCode
      .replace(/"[^"]*"/g, "")
      .replace(/\[[^\]]*\]/g, "")
      .replace(/[\\_*]./g, "")
      .replace(/\b(?:cad|usd|eur|gbp|aud|chf|ca)\b/g, "");
    if (code.includes("#")) continue;
    if (/[yd]/.test(code)) customDateFmtIds.add(Number(idMatch[1]));
    else if (/[hs]/.test(code)) customTimeFmtIds.add(Number(idMatch[1]));
  }

  const cellXfs = xmlElements(stylesXml, "cellXfs").next().value;
  if (!cellXfs) return { dateStyles, timeStyles };

  const xfRe = /<xf\b([^<>]*)>/g;
  let idx = 0;
  while ((m = xfRe.exec(cellXfs.body)) !== null) {
    const fmtIdMatch = /numFmtId="(\d+)"/.exec(m[1]!);
    const fmtId = fmtIdMatch ? Number(fmtIdMatch[1]) : 0;
    if (BUILTIN_DATE_FMT_IDS.has(fmtId) || customDateFmtIds.has(fmtId)) dateStyles.add(idx);
    else if (BUILTIN_TIME_FMT_IDS.has(fmtId) || customTimeFmtIds.has(fmtId)) timeStyles.add(idx);
    idx += 1;
  }
  return { dateStyles, timeStyles };
}

function excelSerialToTime(serial: number): string | null {
  if (!Number.isFinite(serial) || serial < 0) return null;
  const totalMinutes = Math.round((serial - Math.floor(serial)) * 1440) % 1440;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

function excelSerialToIsoDate(serial: number, date1904 = false): string | null {
  if (!Number.isFinite(serial) || serial < 0 || serial > 100000) return null;
  if (serial < 1) return excelSerialToTime(serial);
  const totalMinutes = Math.round(serial * 1440);
  const days = Math.floor(totalMinutes / 1440);
  const remMinutes = totalMinutes % 1440;
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const d = new Date(epoch + days * 86_400_000);
  const iso = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  if (remMinutes === 0) return iso;
  return `${iso} ${String(Math.floor(remMinutes / 60)).padStart(2, "0")}:${String(remMinutes % 60).padStart(2, "0")}`;
}

function columnLettersToIndex(letters: string): number {
  let index = 0;
  for (let i = 0; i < letters.length; i += 1) {
    index = index * 26 + (letters.charCodeAt(i) - 64);
  }
  return index - 1;
}

function findFirstWorksheetXml(zip: { readEntry(name: string): Buffer | undefined }): string {
  const wbXml = zip.readEntry("xl/workbook.xml")?.toString("utf8");
  const relsXml = zip.readEntry("xl/_rels/workbook.xml.rels")?.toString("utf8");
  if (wbXml && relsXml) {
    const sheetRe = /<sheet\b([^<>]*)>/g;
    let firstRelId: string | null = null;
    let firstVisibleRelId: string | null = null;
    let sheetMatch: RegExpExecArray | null;
    while ((sheetMatch = sheetRe.exec(wbXml)) !== null) {
      const attrs = sheetMatch[1]!;
      const relIdMatch = /\br:id="([^"]+)"/.exec(attrs);
      if (!relIdMatch) continue;
      firstRelId ??= relIdMatch[1]!;
      if (!/\bstate="(?:hidden|veryHidden)"/.test(attrs)) {
        firstVisibleRelId = relIdMatch[1]!;
        break;
      }
    }
    const targetRelId = firstVisibleRelId ?? firstRelId;
    if (targetRelId) {
      const relRe = /<Relationship\b([^<>]*)>/g;
      let relMatch: RegExpExecArray | null;
      while ((relMatch = relRe.exec(relsXml)) !== null) {
        const attrs = relMatch[1]!;
        const idMatch = /\bId="([^"]+)"/.exec(attrs);
        if (idMatch?.[1] !== targetRelId) continue;
        const targetMatch = /\bTarget="([^"]+)"/.exec(attrs);
        if (!targetMatch) break;
        const target = normalizeZipPath(targetMatch[1]!);
        const resolved = normalizeZipPath(posix.normalize(target.startsWith("xl/") ? target : `xl/${target}`));
        const buf = zip.readEntry(resolved);
        if (buf) return buf.toString("utf8");
        break;
      }
    }
  }
  const fallback = zip.readEntry("xl/worksheets/sheet1.xml");
  if (!fallback) throw new Error("Missing worksheet in .xlsx archive.");
  return fallback.toString("utf8");
}

/** Reads the first visible worksheet preserving raw (possibly duplicate) header names. */
export function parseXlsxMatrix(buffer: Buffer): { headers: string[]; rows: string[][] } {
  const zip = openZipArchive(buffer);
  const wbXml = zip.readEntry("xl/workbook.xml")?.toString("utf8") ?? "";
  const date1904 = /<workbookPr\b[^<>]*\bdate1904="(?:1|true)"/i.test(wbXml);
  const sharedStrings = parseSharedStrings(zip.readEntry("xl/sharedStrings.xml")?.toString("utf8"));
  const { dateStyles, timeStyles } = parseTemporalStyleIndices(zip.readEntry("xl/styles.xml")?.toString("utf8"));
  const sheetXml = findFirstWorksheetXml(zip);

  const rawRows: Array<Map<number, string>> = [];
  for (const row of xmlElements(sheetXml, "row")) {
    const cells = new Map<number, string>();
    let colFallback = 0;

    for (const { attrs, body } of xmlElements(row.body, "c")) {
      const refMatch = /\br="([A-Z]+)\d+"/.exec(attrs);
      const colIndex = refMatch ? columnLettersToIndex(refMatch[1]!) : colFallback;
      if (colIndex >= MAX_COLUMNS) throw new Error("Invalid .xlsx file: too many columns.");
      colFallback = colIndex + 1;

      const typeMatch = /\bt="([^"]+)"/.exec(attrs);
      const cellType = typeMatch ? typeMatch[1] : "n";
      const styleMatch = /\bs="(\d+)"/.exec(attrs);
      const styleIdx = styleMatch ? Number(styleMatch[1]) : -1;

      let value = "";
      if (cellType === "inlineStr") {
        value = joinText(body);
      } else {
        const found = xmlElements(body, "v").next().value;
        if (!found || found.selfClosing) continue;
        const rawVal = decodeXmlEntities(found.body);
        if (cellType === "s") {
          const shared = /^\d+$/.test(rawVal.trim()) ? sharedStrings[Number(rawVal)] : undefined;
          if (shared === undefined) throw new Error("Damaged .xlsx file: a cell points to a missing text.");
          value = shared;
        } else if (cellType === "b") value = rawVal === "1" ? "true" : "false";
        else if (cellType === "n" && dateStyles.has(styleIdx)) value = excelSerialToIsoDate(Number(rawVal), date1904) ?? rawVal;
        else if (cellType === "n" && timeStyles.has(styleIdx)) value = excelSerialToTime(Number(rawVal)) ?? rawVal;
        else value = rawVal;
      }

      const trimmed = value.trim();
      if (trimmed.length > 0) cells.set(colIndex, trimmed);
    }
    if (cells.size > 0) rawRows.push(cells);
  }

  if (rawRows.length === 0) return { headers: [], rows: [] };
  const [headerRow, ...dataRows] = rawRows;
  let maxCol = 0;
  for (const row of rawRows) {
    for (const col of row.keys()) if (col > maxCol) maxCol = col;
  }

  if (rawRows.length * (maxCol + 1) > MAX_CELLS) throw new Error(".xlsx file has too many cells.");

  const headers: string[] = [];
  for (let c = 0; c <= maxCol; c += 1) {
    headers.push((headerRow!.get(c) ?? "").trim() || `Column ${c + 1}`);
  }

  const rows = dataRows.map((cells) => headers.map((_, c) => cells.get(c) ?? ""));
  return { headers, rows };
}

export function parseXlsxTable(buffer: Buffer): { headers: string[]; rows: Record<string, string>[] } {
  const { headers: rawHeaders, rows: matrix } = parseXlsxMatrix(buffer);
  if (rawHeaders.length === 0) return { headers: [], rows: [] };

  const seen = new Map<string, number>();
  const headers: string[] = [];
  for (const base of rawHeaders) {
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    headers.push(count === 0 ? base : `${base} (${count + 1})`);
  }

  const rows = matrix.map((cells) => {
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c += 1) {
      obj[headers[c]!] = cells[c] ?? "";
    }
    return obj;
  });

  return { headers, rows };
}
