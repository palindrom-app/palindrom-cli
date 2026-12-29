import { inflateRawSync } from "node:zlib";
import { xmlElements } from "../safety/xml.js";

/*
 * Zero-dependency `.xlsx` reader using Node's built-in `node:zlib` (same zip-bomb-guarded model as Palindrom).
 * Reads the first visible worksheet into `{ headers, rows }` entirely in memory.
 */

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;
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

function openZipArchive(buffer: Buffer): { readEntry(name: string): Buffer | undefined } {
  const minPos = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minPos; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error("Invalid .xlsx archive.");

  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);
  const index = new Map<string, ZipEntryMeta>();

  let offset = centralDirOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error("Invalid .xlsx central directory.");
    }
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);

    if (offset + 46 + nameLen > buffer.length) throw new Error("Invalid .xlsx entry.");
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
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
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

const BUILTIN_DATE_FMT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

function parseDateStyleIndices(stylesXml: string | undefined): Set<number> {
  const dateStyles = new Set<number>();
  if (!stylesXml) return dateStyles;

  const customDateFmtIds = new Set<number>();
  const numFmtRe = /<numFmt\b([^<>]*)>/g;
  let m: RegExpExecArray | null;
  while ((m = numFmtRe.exec(stylesXml)) !== null) {
    const attrs = m[1]!;
    const idMatch = /\bnumFmtId="(\d+)"/.exec(attrs);
    const codeMatch = /\bformatCode="([^"]*)"/.exec(attrs);
    if (!idMatch || !codeMatch) continue;
    const code = decodeXmlEntities(codeMatch[1]!).replace(/"[^"]*"/g, "").toLowerCase();
    if (/[ymd]/.test(code) && !/\[h\]/.test(code)) customDateFmtIds.add(Number(idMatch[1]));
  }

  const cellXfs = xmlElements(stylesXml, "cellXfs").next().value;
  if (!cellXfs) return dateStyles;

  const xfRe = /<xf\b([^<>]*)>/g;
  let idx = 0;
  while ((m = xfRe.exec(cellXfs.body)) !== null) {
    const fmtIdMatch = /numFmtId="(\d+)"/.exec(m[1]!);
    const fmtId = fmtIdMatch ? Number(fmtIdMatch[1]) : 0;
    if (BUILTIN_DATE_FMT_IDS.has(fmtId) || customDateFmtIds.has(fmtId)) dateStyles.add(idx);
    idx += 1;
  }
  return dateStyles;
}

function excelSerialToIsoDate(serial: number): string | null {
  if (!Number.isFinite(serial) || serial < 1 || serial > 100000) return null;
  const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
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
        const resolved = target.startsWith("xl/") ? target : `xl/${target}`;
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

export function parseXlsxTable(buffer: Buffer): { headers: string[]; rows: Record<string, string>[] } {
  const zip = openZipArchive(buffer);
  const sharedStrings = parseSharedStrings(zip.readEntry("xl/sharedStrings.xml")?.toString("utf8"));
  const dateStyles = parseDateStyleIndices(zip.readEntry("xl/styles.xml")?.toString("utf8"));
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
        else if (cellType === "n" && dateStyles.has(styleIdx)) value = excelSerialToIsoDate(Number(rawVal)) ?? rawVal;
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

  const seen = new Map<string, number>();
  const headers: string[] = [];
  for (let c = 0; c <= maxCol; c += 1) {
    const base = (headerRow!.get(c) ?? "").trim() || `Column ${c + 1}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    headers.push(count === 0 ? base : `${base} (${count + 1})`);
  }

  const rows = dataRows.map((cells) => {
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c += 1) {
      obj[headers[c]!] = cells.get(c) ?? "";
    }
    return obj;
  });

  return { headers, rows };
}
