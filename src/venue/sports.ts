import type { ParsedVenueReport } from "./report.js";

/*
 * Music licence of sports events. Sources: SOCAN Tariff 9 (2024-2026) and Entandem's "Sports Events" form, which adds
 * Ré:Sonne. Declared per quarter, within 30 days of its end: not the concert tariff, and not sent to Palindrom.
 */

const SOCAN_RATE = 0.001;
const SOCAN_MINIMUM_CENTS = 800;
const RESOUND_RATE = 0.00048;
/** Ré:Sonne when admission is free. The form has no minimum for the other events. */
const RESOUND_FREE_EVENT_CENTS = 500;
const DUE_DAY = ["04-30", "07-30", "10-30", "01-30"] as const;

export type SportsReport = {
  event: "sports";
  events: { name: string; performedOn: string; startTime: string; receiptsBeforeTaxes: number; socan: number; resound: number }[];
  /** One declaration per quarter. */
  declarations: { quarter: string; dueOn: string; events: number; totalBeforeTaxes: number }[];
  taxes: ParsedVenueReport["taxes"];
  amountColumn: string;
  skippedRows: number;
  upcoming: number;
  estimates: { socanTariff9Total: number; resoundTotal: number; combinedTotalBeforeTaxes: number; currency: "CAD" };
  notice: string;
};

function quarterOf(day: string): { quarter: string; dueOn: string } {
  const year = Number(day.slice(0, 4));
  const index = Math.floor((Number(day.slice(5, 7)) - 1) / 3);
  return { quarter: `${year}-Q${index + 1}`, dueOn: `${index === 3 ? year + 1 : year}-${DUE_DAY[index]!}` };
}

/** Same rows as a concert report, counted with the sports tariff. */
export function toSportsReport(report: ParsedVenueReport): SportsReport {
  const byQuarter = new Map<string, { dueOn: string; events: number; cents: number }>();
  let socanCents = 0;
  let resoundCents = 0;

  const events = report.concerts.map((row) => {
    const receipts = row.amountBeforeTaxes ?? 0;
    const socan = Math.max(Math.round(receipts * SOCAN_RATE * 100), SOCAN_MINIMUM_CENTS);
    const resound = receipts === 0 ? RESOUND_FREE_EVENT_CENTS : Math.round(receipts * RESOUND_RATE * 100);
    socanCents += socan;
    resoundCents += resound;
    const { quarter, dueOn } = quarterOf(row.performedOn);
    const entry = byQuarter.get(quarter) ?? { dueOn, events: 0, cents: 0 };
    byQuarter.set(quarter, { dueOn, events: entry.events + 1, cents: entry.cents + socan + resound });
    return {
      name: row.artist,
      performedOn: row.performedOn,
      startTime: row.startTime,
      receiptsBeforeTaxes: receipts,
      socan: socan / 100,
      resound: resound / 100,
    };
  });

  return {
    event: "sports",
    events,
    declarations: [...byQuarter].map(([quarter, { dueOn, events: count, cents }]) => ({
      quarter,
      dueOn,
      events: count,
      totalBeforeTaxes: cents / 100,
    })),
    taxes: report.taxes,
    amountColumn: report.amountColumn,
    skippedRows: report.skippedRows,
    upcoming: report.upcoming,
    estimates: {
      socanTariff9Total: socanCents / 100,
      resoundTotal: resoundCents / 100,
      combinedTotalBeforeTaxes: (socanCents + resoundCents) / 100,
      currency: "CAD",
    },
    notice: "Complimentary tickets are not counted: add each one at half the lowest price paid in its category.",
  };
}
