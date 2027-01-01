import { createInterface } from "node:readline/promises";
import { parseIsoDate } from "../cue/normalize.js";

/*
 * Annual music licences of a bar or club, from a few answers: there is no file to read. Declared and paid by January 31.
 * Sources: SOCAN Tariff 18 (2023-2025, Canada Gazette, March 28, 2026) for dancing; Entandem's forms for everything else
 * (18/6.A, 20/5.C, 3.A, 15.A/3.B). Amounts before taxes.
 */

export type BarLang = "fr" | "en";

/** 0: the place does not do this. */
export type BarAnswers = {
  openDays: number;
  months: number;
  danceCapacity: number;
  karaokeDays: number;
  performerFees: number;
  area: number;
};

const QUESTIONS: { key: keyof BarAnswers; flag: string; min: number; max: number; integer: boolean; fr: string; en: string }[] = [
  {
    key: "openDays", flag: "open-days", min: 1, max: 7, integer: true,
    fr: "Combien de jours par semaine êtes-vous ouvert ? (1 à 7)",
    en: "How many days a week are you open? (1 to 7)",
  },
  {
    key: "months", flag: "months", min: 1, max: 12, integer: true,
    fr: "Combien de mois par année ? (1 à 12)",
    en: "How many months a year? (1 to 12)",
  },
  {
    key: "danceCapacity", flag: "dance-capacity", min: 0, max: 100_000, integer: true,
    fr: "Danse avec un DJ ou de la musique enregistrée : quelle est la capacité légale de la salle où l'on danse ? (0 si on ne danse pas)",
    en: "Dancing to a DJ or recorded music: what is the legal capacity of the room where dancing takes place? (0 if there is no dancing)",
  },
  {
    key: "karaokeDays", flag: "karaoke-days", min: 0, max: 7, integer: true,
    fr: "Combien de jours de karaoké par semaine ? (0 si aucun)",
    en: "How many days of karaoke a week? (0 if none)",
  },
  {
    key: "performerFees", flag: "performer-fees", min: 0, max: 100_000_000, integer: false,
    fr: "Musiciens sur place : combien leur versez-vous par année, en dollars ? (0 si aucun)",
    en: "Live musicians: how much do you pay them a year, in dollars? (0 if none)",
  },
  {
    key: "area", flag: "area", min: 0, max: 1_000_000, integer: false,
    fr: "Musique de fond : quelle est votre superficie en mètres carrés ? (0 si aucune, ou si votre fournisseur paie déjà)",
    en: "Background music: what is your area in square metres? (0 if none, or if your supplier already pays)",
  },
];

export const BAR_FLAGS: readonly string[] = QUESTIONS.map(({ flag }) => flag);

/** "12 000,50 $", "12,000.50" or "12000". Null when it is not clearly a number. */
export function readNumber(text: string): number | null {
  const compact = text.replace(/[\s$]/gu, "");
  const plain = /^[1-9]\d{0,2}(,\d{3})+(\.\d{1,2})?$/.test(compact) ? compact.replaceAll(",", "") : compact.replace(",", ".");
  return /^\d+(\.\d{1,2})?$/.test(plain) ? Number(plain) : null;
}

function check(question: (typeof QUESTIONS)[number], text: string, maxOverride?: number): number | null {
  const value = readNumber(text);
  const max = maxOverride ?? question.max;
  if (value === null || value < question.min || value > max) return null;
  return question.integer && !Number.isInteger(value) ? null : value;
}

/** Answers given as options. Nothing is assumed: what the tariff needs and nobody said is an error. */
export function readBarFlags(flags: Record<string, string | boolean>): BarAnswers {
  const answers: BarAnswers = { openDays: 0, months: 0, danceCapacity: 0, karaokeDays: 0, performerFees: 0, area: 0 };
  for (const question of QUESTIONS) {
    const raw = flags[question.flag];
    if (raw === undefined) continue;
    const value = typeof raw === "string" ? check(question, raw) : null;
    if (value === null) throw new Error(`Invalid --${question.flag}. Expected a number from ${question.min} to ${question.max}.`);
    answers[question.key] = value;
  }
  if ((answers.danceCapacity > 0 || answers.area > 0) && (answers.openDays === 0 || answers.months === 0)) {
    throw new Error("--dance-capacity and --area also need --open-days and --months.");
  }
  if (answers.openDays > 0 && answers.karaokeDays > answers.openDays) {
    throw new Error("--karaoke-days cannot exceed --open-days.");
  }
  return answers;
}

export type Ask = (question: string) => Promise<string>;

/** One question at a time, asked again until the answer is a number the tariff can use. */
export async function askBarAnswers(lang: BarLang, ask: Ask): Promise<BarAnswers> {
  const answers = {} as BarAnswers;
  for (const question of QUESTIONS) {
    const max = question.key === "karaokeDays" ? answers.openDays : question.max;
    let value = check(question, await ask(`${question[lang]} `), max);
    while (value === null) {
      const range = lang === "fr" ? `Un nombre de ${question.min} à ${max}, s’il vous plaît : ` : `A number from ${question.min} to ${max}, please: `;
      value = check(question, await ask(range), max);
    }
    answers[question.key] = value;
  }
  return answers;
}

/** Questions go to stderr: the result alone is on stdout. */
export async function askInTerminal(lang: BarLang): Promise<BarAnswers> {
  const lines = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await askBarAnswers(lang, (question) => lines.question(question));
  } finally {
    lines.close();
  }
}

export type BarLicenceId = "dancing" | "karaoke" | "live" | "background";

export type BarReport = {
  venue: "bar";
  answers: BarAnswers;
  licences: { id: BarLicenceId; tariffs: string; socan: number; resound: number; total: number }[];
  dueOn: string;
  estimates: { socanTotal: number; resoundTotal: number; combinedTotalBeforeTaxes: number; currency: "CAD" };
  notices: string[];
};

/** [6 months or less and 1-3 days, one of the two, more than 6 months and 4-7 days], up to 100 people, in cents. */
const DANCE_SOCAN = [35_676, 71_350, 142_700] as const;
const DANCE_RESOUND = [16_089, 32_177, 64_353] as const;

const NOTICES = {
  estimate: {
    fr: "Estimation avant taxes, aux derniers tarifs connus. Entandem peut les changer pour votre année de licence.",
    en: "Estimate before taxes, at the latest known tariffs. Entandem may change them for your licence year.",
  },
  first: {
    fr: "Une première licence n’a pas la même date limite : demandez-la à Entandem.",
    en: "A first licence does not have the same deadline: ask Entandem.",
  },
  dancing: {
    fr: "Danse : le formulaire en ligne d’Entandem peut afficher un montant SOCAN plus bas. Cette estimation suit le tarif publié en mars 2026 pour les années 2023 à 2025, le dernier homologué connu.",
    en: "Dancing: Entandem’s online form may show a lower SOCAN amount. This estimate follows the tariff published in March 2026 for the years 2023 to 2025, the latest one known to be approved.",
  },
  shows: {
    fr: "Non compris : les concerts avec billets et la musique enregistrée qui accompagne un spectacle (humour, drag, danse), qui ont d’autres tarifs.",
    en: "Not included: ticketed concerts, and recorded music that accompanies a show (comedy, drag, dance), which have other tariffs.",
  },
} as const;

function nextJanuary31(today: string): string {
  const valid = parseIsoDate(today);
  if (!valid) throw new Error(`Invalid --today date "${today}". Expected YYYY-MM-DD.`);
  const year = Number(valid.slice(0, 4));
  return `${valid.slice(5) <= "01-31" ? year : year + 1}-01-31`;
}

export function quoteBar(answers: BarAnswers, options: { today: string; lang: BarLang }): BarReport {
  const { openDays, months, danceCapacity, karaokeDays, performerFees, area } = answers;
  const cents: { id: BarLicenceId; tariffs: string; socan: number; resound: number }[] = [];

  if (danceCapacity > 0) {
    const level = (months > 6 ? 1 : 0) + (openDays > 3 ? 1 : 0);
    // +10 % of the base for each 20 people, or part of 20, above 100.
    const tenths = 10 + Math.max(0, Math.ceil((danceCapacity - 100) / 20));
    cents.push({
      id: "dancing",
      tariffs: "SOCAN 18 + Ré:Sonne 6.A",
      socan: Math.round((DANCE_SOCAN[level]! * tenths) / 10),
      resound: Math.round((DANCE_RESOUND[level]! * tenths) / 10),
    });
  }
  if (karaokeDays > 0) {
    const often = karaokeDays > 3;
    cents.push({ id: "karaoke", tariffs: "SOCAN 20 + Ré:Sonne 5.C", socan: often ? 29_568 : 20_520, resound: often ? 12_400 : 8_606 });
  }
  if (performerFees > 0) {
    cents.push({ id: "live", tariffs: "SOCAN 3.A", socan: Math.max(Math.round(performerFees * 3), 8_976), resound: 0 });
  }
  if (area > 0) {
    const daysOpen = Math.round((openDays * 365 * months) / (7 * 12));
    cents.push({
      id: "background",
      tariffs: "SOCAN 15.A + Ré:Sonne 3.B",
      socan: Math.max(Math.round(area * (months < 6 ? 61.5 : 123)), 9_451),
      resound: Math.max(Math.round(area * daysOpen * 0.3062), 3_500),
    });
  }

  const socan = cents.reduce((sum, licence) => sum + licence.socan, 0);
  const resound = cents.reduce((sum, licence) => sum + licence.resound, 0);
  const notices = [NOTICES.estimate, NOTICES.first, ...(danceCapacity > 0 ? [NOTICES.dancing] : []), NOTICES.shows];
  return {
    venue: "bar",
    answers,
    licences: cents.map((licence) => ({
      ...licence,
      socan: licence.socan / 100,
      resound: licence.resound / 100,
      total: (licence.socan + licence.resound) / 100,
    })),
    dueOn: nextJanuary31(options.today),
    estimates: { socanTotal: socan / 100, resoundTotal: resound / 100, combinedTotalBeforeTaxes: (socan + resound) / 100, currency: "CAD" },
    notices: notices.map((notice) => notice[options.lang]),
  };
}

const LABELS = {
  fr: { dancing: "Danse", karaoke: "Karaoké", live: "Musiciens sur place", background: "Musique de fond", total: "Total par année", due: "À déclarer et à payer à Entandem au plus tard le", none: "Aucune licence à estimer avec ces réponses." },
  en: { dancing: "Dancing", karaoke: "Karaoke", live: "Live musicians", background: "Background music", total: "Total per year", due: "To declare and pay to Entandem by", none: "No licence to estimate with these answers." },
} as const;

export function formatBarReport(report: BarReport, lang: BarLang): string {
  const labels = LABELS[lang];
  if (report.licences.length === 0) return `${labels.none}\n`;
  const money = new Intl.NumberFormat(lang === "fr" ? "fr-CA" : "en-CA", { style: "currency", currency: "CAD" });
  const due = new Intl.DateTimeFormat(lang === "fr" ? "fr-CA" : "en-CA", { dateStyle: "long", timeZone: "UTC" }).format(new Date(`${report.dueOn}T00:00:00Z`));
  const row = (label: string, amount: number, detail = "") => `${label.padEnd(22)}${money.format(amount).padStart(14)}${detail}`;
  return [
    "",
    ...report.licences.map((licence) => row(labels[licence.id], licence.total, `   ${licence.tariffs}`)),
    row(labels.total, report.estimates.combinedTotalBeforeTaxes),
    "",
    `${labels.due} ${due}.`,
    "",
    ...report.notices.map((notice) => `- ${notice}`),
    "",
  ].join("\n");
}
