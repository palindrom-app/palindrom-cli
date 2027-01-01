import { normalizeText, parseIsoDate } from "../cue/normalize.js";
import { readInputFile } from "../safety/files.js";
import { decodeText } from "../safety/text.js";
import { parseDelimited } from "../society/split.js";
import type { VenueConcertItem } from "../types.js";
import { parseXlsxTable } from "./xlsx.js";

/*
 * Local zero-PII box office report parser (Tuxedo, Le Point de Vente, Ticketpro, Eventbrite, Zeffy)
 * and SOCAN Tariff 4.A (2025-2027) licence estimator.
 * Buyer columns (name, email, phone, card, address) are NEVER read, logged, or emitted.
 */

const SOCAN_RATE = 0.03;
export const SOCAN_MINIMUM_FEE = 49.93;
export const RESOUND_FEE = 15;
const QUEBEC_TAXES = 1.14975;

const roundCents = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

export function estimateSocanLicenceFee(amountBeforeTaxes: number): number {
  return Math.max(roundCents(amountBeforeTaxes * SOCAN_RATE), SOCAN_MINIMUM_FEE);
}

export function stripQuebecTaxes(amountWithTaxes: number): number {
  return roundCents(amountWithTaxes / QUEBEC_TAXES);
}

const DATE_NAMES = [
  "date du spectacle",
  "date du concert",
  "date de la representation",
  "date de representation",
  "date de l evenement",
  "date evenement",
  "date spectacle",
  "date representation",
  "date de debut",
  "event start date",
  "start date",
  "event date",
  "show date",
  "performance date",
  "concert date",
  "representation",
  "date",
];

const SHOW_NAMES = [
  "artiste",
  "artist",
  "interprete",
  "nom du spectacle",
  "titre du spectacle",
  "spectacle",
  "nom de l evenement",
  "titre de l evenement",
  "evenement",
  "event title",
  "event name",
  "event",
  "show name",
  "show",
  "concert",
  "titre",
  "title",
  "match",
  "game",
  "competition",
];

const TIME_NAMES = [
  "heure du spectacle",
  "heure de representation",
  "heure de debut",
  "event start time",
  "heure",
  "event time",
  "show time",
  "start time",
];

const BEFORE_TAXES =
  /hors taxes?|avant taxes?|sans taxes?|sous total|sub ?total|before tax(?:es)?|excluding tax(?:es)?|excl tax(?:es)?|pre tax|net ticket sales/;

const AMOUNT_NAMES = [
  "recettes brutes",
  "recettes billetterie",
  "ventes nettes",
  "recettes",
  "recette",
  "revenus bruts",
  "revenus",
  "revenu",
  "ventes brutes",
  "ventes",
  "gross receipts",
  "gross ticket sales",
  "gross sales",
  "gross revenue",
  "ticket revenue",
  "revenue",
  "sales",
  "montant total",
  "montant",
  "total",
  "amount",
];

const NOT_RECEIPTS = /frais|fees?\b|tax|tps|tvq|gst|qst|rembours|refund|rabais|discount|nombre|number|quantit|\bqte\b|\bnb\b/;

function findColumn(headers: readonly string[], names: readonly string[]): string | null {
  const known = new Map(headers.map((header) => [normalizeText(header), header]));
  for (const name of names) {
    if (known.has(name)) return known.get(name)!;
  }
  return null;
}

function findAmountColumn(headers: readonly string[]): { column: string; taxes: "excluded" | "unknown" } | null {
  const beforeTaxes = headers.filter((header) => {
    const name = normalizeText(header);
    return BEFORE_TAXES.test(name) && !NOT_RECEIPTS.test(name.replace(BEFORE_TAXES, " "));
  });
  if (beforeTaxes.length > 1) return null;
  if (beforeTaxes[0]) return { column: beforeTaxes[0], taxes: "excluded" };
  const column = findColumn(headers, AMOUNT_NAMES);
  return column ? { column, taxes: "unknown" } : null;
}

type DayOrder = "day_first" | "month_first";
const SLASHED = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/;

function dayOrder(dates: readonly string[]): DayOrder | null {
  let order: DayOrder | null = null;
  for (const value of dates) {
    const match = SLASHED.exec(value);
    if (!match) continue;
    const first = Number(match[1]);
    const second = Number(match[2]);
    if (first > 12 && second > 12) continue;
    const found = first > 12 ? "day_first" : second > 12 ? "month_first" : null;
    if (found && order && found !== order) return null;
    order ??= found;
  }
  return order;
}

function splitDateTime(value: string): { day: string; time: string } {
  const match = /^([^\sTt]+)(?:(?:[Tt]|\s+(?:[-–—]\s*)?)(\S.*))?$/.exec(value.trim().slice(0, 100));
  return { day: match?.[1] ?? "", time: match?.[2] ?? "" };
}

function parseDay(day: string, order: DayOrder | null): string | null {
  const iso = parseIsoDate(day);
  if (iso) return iso;
  if (/^\d{4}[/.]\d{1,2}[/.]\d{1,2}$/.test(day)) {
    const normalizedIso = parseIsoDate(day.replace(/[/.]/g, "-"));
    if (normalizedIso) return normalizedIso;
  }
  const match = SLASHED.exec(day);
  if (!match) return null;
  const [, first, second, year] = match;
  if (!order) {
    return Number(first) === Number(second) ? parseIsoDate(`${year}-${first}-${second}`) : null;
  }
  return parseIsoDate(order === "day_first" ? `${year}-${second}-${first}` : `${year}-${first}-${second}`);
}

export function parseTime(value: string | null | undefined): string {
  const match =
    /^(\d{1,2})(?:\s?[:h]\s?(\d{2})?(?::\d{2}(?:\.\d+)?)?|\s*(?=(?:am|pm)\b))\s*(?:(am|pm)|(?:z|[+-]\d{2}:?\d{2}))?$/i.exec(
      value?.trim() ?? "",
    );
  if (!match) return "";
  const half = match[3]?.toLowerCase();
  let hour = Number(match[1]);
  if (half && (hour < 1 || hour > 12)) return "";
  if (half) hour = (hour % 12) + (half === "pm" ? 12 : 0);
  const minute = Number(match[2] ?? "0");
  if (hour > 23 || minute > 59) return "";
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function parseDecimal(raw: string | undefined): number | null {
  if (!raw) return null;
  let text = raw.replace(/\u00a0/g, " ").trim();
  let negative = false;
  if (text.startsWith("(") && text.endsWith(")")) {
    negative = true;
    text = text.slice(1, -1).trim();
  }
  const cleaned = text.replace(/\b(?:CAD|USD|EUR|CA)\b/gi, "").replace(/[$€£\s]/g, "").trim();
  if (!cleaned) return null;
  // Support French decimals like `1 234,50` or English `1,234.50`
  const hasComma = cleaned.includes(",");
  const hasDot = cleaned.includes(".");
  let normalized = cleaned;
  if (hasComma && hasDot) {
    normalized = cleaned.lastIndexOf(",") > cleaned.lastIndexOf(".")
      ? cleaned.replace(/\./g, "").replace(",", ".")
      : cleaned.replace(/,/g, "");
  } else if (hasComma) {
    if (/^-?[1-9]\d{0,2}(?:,\d{3})+$/.test(cleaned)) {
      normalized = cleaned.replace(/,/g, "");
    } else if (/^-?\d+,\d+$/.test(cleaned)) {
      normalized = cleaned.replace(",", ".");
    } else {
      return null;
    }
  }
  const num = Number(normalized);
  if (!Number.isFinite(num)) return null;
  return negative ? -Math.abs(num) : num;
}

export type ParsedVenueReport = {
  concerts: VenueConcertItem[];
  taxes: "excluded" | "unknown";
  amountColumn: string;
  skippedRows: number;
  upcoming: number;
  estimates: {
    socanTariff4ATotal: number;
    resoundTotal: number;
    combinedTotalBeforeTaxes: number;
    currency: "CAD";
  };
  notices: string[];
};

export function parseBoxOfficeReportTable(
  table: { headers: readonly string[]; rows: readonly Record<string, string>[] },
  options: { today: string; taxesIncluded?: boolean; associationMember?: boolean },
): { ok: true; report: ParsedVenueReport } | { ok: false; error: string } {
  const today = parseIsoDate(options.today);
  if (!today) {
    return { ok: false, error: `Invalid reference date "${options.today}". Expected YYYY-MM-DD.` };
  }
  const { headers, rows } = table;
  if (headers.length === 0) {
    return { ok: false, error: "Empty box-office report." };
  }

  const dateColumn = findColumn(headers, DATE_NAMES);
  const showColumn = findColumn(headers, SHOW_NAMES);
  const timeColumn = findColumn(headers, TIME_NAMES);
  const amountColumn = findAmountColumn(headers);
  if (!dateColumn || !showColumn || !amountColumn) {
    return {
      ok: false,
      error: "Could not unambiguously identify date, artist/show, and receipts columns. Check the CSV headers.",
    };
  }

  const order = dayOrder(rows.map((row) => splitDateTime(row[dateColumn] ?? "").day));
  const byConcert = new Map<string, { artist: string; performedOn: string; startTime: string; cents: number }>();
  let skippedRows = 0;

  for (const row of rows) {
    const dated = splitDateTime(row[dateColumn] ?? "");
    const performedOn = parseDay(dated.day, order);
    if (!performedOn && !order && SLASHED.test(dated.day)) {
      return { ok: false, error: "Ambiguous date format (DD/MM vs MM/DD cannot be determined safely)." };
    }
    const artist = (row[showColumn] ?? "").trim().slice(0, 200);
    // Last barrier: an email address here means that the columns are mixed up.
    if (/[^\s@]@[^\s@]/.test(artist)) {
      return { ok: false, error: `The "${showColumn}" column contains an email address: check the file, its columns look shifted.` };
    }
    const artistKey = normalizeText(artist);
    const amount = parseDecimal(row[amountColumn.column]);
    if (!performedOn || !artistKey || amount === null) {
      skippedRows += 1;
      continue;
    }
    const startTime = parseTime((timeColumn && row[timeColumn]?.trim()) || dated.time);
    const key = `${performedOn}|${startTime}|${artistKey}`;
    const entry = byConcert.get(key) ?? { artist, performedOn, startTime, cents: 0 };
    entry.cents += Math.round(amount * 100);
    byConcert.set(key, entry);
  }

  const all = [...byConcert.values()];
  if (all.length === 0) {
    return { ok: false, error: "No valid non-negative concert receipts found in report." };
  }

  const past = all
    .filter((c) => c.performedOn <= today)
    .sort((a, b) => a.performedOn.localeCompare(b.performedOn) || a.startTime.localeCompare(b.startTime));

  if (past.some((c) => c.cents < 0)) {
    return { ok: false, error: "Report contains a past concert with negative net receipts. Check refunds before submitting." };
  }

  // Never strip taxes a second time when the column already declares pre-tax amounts.
  const shouldStripTaxes = Boolean(options.taxesIncluded) && amountColumn.taxes !== "excluded";
  const effectiveTaxes: "excluded" | "unknown" = shouldStripTaxes ? "excluded" : amountColumn.taxes;
  const concerts: VenueConcertItem[] = past.map((c) => {
    const rawAmount = roundCents(c.cents / 100);
    const amountBeforeTaxes = shouldStripTaxes ? stripQuebecTaxes(rawAmount) : rawAmount;
    return {
      artist: c.artist,
      performedOn: c.performedOn,
      startTime: c.startTime,
      amountBeforeTaxes,
      isFree: amountBeforeTaxes === 0,
      promoter: null,
    };
  });

  const socanTariff4ATotal = roundCents(
    concerts.reduce((sum, c) => sum + estimateSocanLicenceFee(c.amountBeforeTaxes ?? 0), 0),
  );
  const resoundTotal = options.associationMember ? 0 : roundCents(concerts.length * RESOUND_FEE);

  const notices: string[] = [];
  if (concerts.some((c) => c.isFree)) {
    notices.push(
      "Free concerts: SOCAN Tariff 4.A is 3% of performer fees (min. $49.93). The estimate uses the $49.93 floor because box-office reports do not include performer fees.",
    );
  }
  if (!options.associationMember && concerts.length > 0) {
    notices.push(
      "Ré:Sonne ($15/concert) applies only when recorded music is played (pre-show, intermission, backing tracks, DJ). Omit it for purely live concerts without recorded music.",
    );
  }
  if (concerts.length > 0) {
    notices.push("Estimates follow SOCAN Tariff 4.A (popular music concerts). Classical concerts follow SOCAN Tariff 4.B.");
  }

  return {
    ok: true,
    report: {
      concerts,
      taxes: effectiveTaxes,
      amountColumn: amountColumn.column,
      skippedRows,
      upcoming: all.length - past.length,
      estimates: {
        socanTariff4ATotal,
        resoundTotal,
        combinedTotalBeforeTaxes: roundCents(socanTariff4ATotal + resoundTotal),
        currency: "CAD",
      },
      notices,
    },
  };
}

export function parseBoxOfficeReportCsv(
  content: string,
  options: { today: string; taxesIncluded?: boolean; associationMember?: boolean },
): { ok: true; report: ParsedVenueReport } | { ok: false; error: string } {
  try {
    // Strict on purpose: in a shifted or badly quoted line, a buyer's name can land in the artist column.
    const { headers, rows } = parseDelimited(content);
    const records = rows.map((row) => Object.fromEntries(headers.map((header, index) => [header, row[index]!])));
    return parseBoxOfficeReportTable({ headers, rows: records }, options);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Invalid report." };
  }
}

/** Parses a local `.csv`, `.tsv`, `.txt`, or `.xlsx` box-office report in memory without exposing buyer PII. */
export function parseBoxOfficeReportFile(
  filePath: string,
  options: { today: string; taxesIncluded?: boolean; associationMember?: boolean },
): { ok: true; report: ParsedVenueReport } | { ok: false; error: string } {
  const content = readInputFile(filePath);
  if (/\.xlsx$/i.test(filePath)) {
    try {
      const table = parseXlsxTable(content);
      return parseBoxOfficeReportTable(table, options);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Invalid .xlsx file." };
    }
  }
  return parseBoxOfficeReportCsv(decodeText(content), options);
}
