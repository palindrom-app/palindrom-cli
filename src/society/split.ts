import { basename } from "node:path";
import { readInputFile } from "../safety/files.js";
import { decodeText } from "../safety/text.js";
import { parseXlsxMatrix } from "../venue/xlsx.js";

/*
 * Splits a society's distribution file on the society's own machine. Only the lines of the members it confirmed leave it:
 * everyone else stays in the file, and is only ever counted.
 */

export type Table = { headers: string[]; rows: string[][] };

/** Same rule as the server: spaces and case never tell two members apart, zeros can. */
export function normalizeMemberNumber(value: string): string {
  return value.replace(/\s+/g, "").toUpperCase();
}

function parseRecords(text: string, delimiter: string): string[][] {
  const records: string[][] = [];
  let fields: string[] = [];
  let current = "";
  let quoted = false;
  let closed = false;
  const endRecord = () => {
    fields.push(current);
    if (fields.some((cell) => cell.trim() !== "")) records.push(fields);
    fields = [];
    current = "";
    closed = false;
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch !== '"') current += ch;
      else if (text[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (closed && ch !== delimiter && ch !== "\n" && ch !== "\r") {
      // The quote closed here was opened on another line: everything between the two is mixed up.
      if (ch.trim() !== "") throw new Error(`Record ${records.length + 1} has text after a closing quote: the file is damaged.`);
    } else if (ch === '"' && current.trim() === "") {
      quoted = true;
      current = "";
    } else if (ch === delimiter) {
      fields.push(current);
      current = "";
      closed = false;
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      endRecord();
    } else current += ch;
  }
  // A quote never closed would swallow the next members into one cell.
  if (quoted) throw new Error("A quoted cell never ends: the file is damaged or incomplete.");
  if (current !== "" || fields.length > 0) endRecord();
  return records;
}

export function parseDelimited(content: string): Table {
  const text = content.replace(/^\uFEFF/, "");
  if (text.trim() === "") return { headers: [], rows: [] };
  const headerStart = text.replace(/^(?:[ \t]*\r?\n)+/, "");
  // Scan the first logical header record outside quotes so quoted commas or newlines inside a column name don't skew detection.
  let unquoted = "";
  let inQuotes = false;
  for (let i = 0; i < headerStart.length; i += 1) {
    const ch = headerStart[i]!;
    if (inQuotes) {
      if (ch === '"' && headerStart[i + 1] === '"') i += 1;
      else if (ch === '"') inQuotes = false;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === "\n" || ch === "\r") {
      break;
    } else {
      unquoted += ch;
    }
  }
  const count = (delimiter: string) => unquoted.split(delimiter).length;
  const delimiter = [";", "\t", ","].reduce((best, candidate) => (count(candidate) > count(best) ? candidate : best));
  const [header = [], ...rows] = parseRecords(text, delimiter);
  const headers = header.map((cell) => cell.trim());
  // A line with more cells than columns is shifted: its member number cannot be trusted.
  const shifted = rows.findIndex((row) => row.slice(headers.length).some((cell) => cell.trim() !== ""));
  if (shifted >= 0) throw new Error(`Data line ${shifted + 1} has more cells than the header.`);
  // Same shift, hidden by an empty last cell. A separator at the end of EVERY line is only a habit of some tools.
  const wider = rows.findIndex((row) => row.length > headers.length);
  if (wider >= 0 && (rows.length === 1 || rows.some((row) => row.length !== rows[wider]!.length))) {
    throw new Error(`Data line ${wider + 1} has more cells than the header.`);
  }
  // A truncated line (fewer cells than header, e.g. broken newline in a cell) can also drop fields or mix records.
  const shorter = rows.findIndex((row) => row.length < headers.length);
  if (shorter >= 0) throw new Error(`Data line ${shorter + 1} has fewer cells than the header.`);
  return { headers, rows: rows.map((row) => headers.map((_, index) => (row[index] ?? "").trim())) };
}

export function readTable(path: string): Table {
  const buffer = readInputFile(path);
  if (/\.xlsx$/i.test(path)) {
    const table = parseXlsxMatrix(buffer);
    if (table.headers.length === 0) throw new Error("Empty file.");
    return table;
  }
  const table = parseDelimited(decodeText(buffer));
  if (table.headers.length === 0) throw new Error("Empty file.");
  return table;
}

function toCsv({ headers, rows }: Table): string {
  const cell = (value: string) => (/[",;\t\r\n]/.test(value) || value !== value.trim() ? `"${value.replaceAll('"', '""')}"` : value);
  return `${[headers, ...rows].map((row) => row.map(cell).join(",")).join("\n")}\n`;
}

export type SplitMember = { id: string; memberNumber: string };
export type MemberPart = SplitMember & { lines: number; content: string };
export type SplitReport = {
  file: string;
  /** Data lines in the whole file. */
  lines: number;
  /** Lines without a member number: they are never sent. */
  linesWithoutMember: number;
  /** Lines of members who did not ask, or whom the society did not confirm: they stay here. */
  linesKept: number;
  /** Confirmed members with no line in this file. */
  absent: string[];
  parts: MemberPart[];
};

/** `memberColumn` is named by the society, never guessed: a wrong column would send someone else's lines. */
export function splitByMember(file: string, table: Table, memberColumn: string, members: readonly SplitMember[]): SplitReport {
  const wanted = memberColumn.trim().toLowerCase();
  const matches = table.headers.flatMap((header, index) => (header.trim().toLowerCase() === wanted ? [index] : []));
  if (matches.length !== 1) {
    const problem = matches.length === 0 ? "No column is" : "Several columns are";
    throw new Error(`${problem} named "${memberColumn}". Columns: ${table.headers.join(", ")}`);
  }
  const byMember = new Map<string, string[][]>();
  let linesWithoutMember = 0;
  for (const row of table.rows) {
    const number = normalizeMemberNumber(row[matches[0]!]!);
    if (number === "") {
      linesWithoutMember += 1;
      continue;
    }
    const rows = byMember.get(number);
    if (rows) rows.push(row);
    else byMember.set(number, [row]);
  }
  const parts: MemberPart[] = [];
  const absent = new Set<string>();
  const sent = new Set<string>();
  for (const { id, memberNumber } of members) {
    const number = normalizeMemberNumber(memberNumber);
    const rows = byMember.get(number);
    if (!rows) {
      absent.add(number);
      continue;
    }
    sent.add(number);
    parts.push({ id, memberNumber: number, lines: rows.length, content: toCsv({ headers: table.headers, rows }) });
  }
  const linesSent = [...sent].reduce((total, number) => total + byMember.get(number)!.length, 0);
  return {
    file: basename(file),
    lines: table.rows.length,
    linesWithoutMember,
    linesKept: table.rows.length - linesWithoutMember - linesSent,
    absent: [...absent],
    parts,
  };
}
