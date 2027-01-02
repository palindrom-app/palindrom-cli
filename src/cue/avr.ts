import { z } from "zod";
import type { CueItem, CueSheetDocument, CueUsageType } from "../types.js";
import { normalizeIswc, parseIsoDate } from "./normalize.js";

/*
 * Cue sheet in AVR+ 1.0, CISAC's JSON format (https://formats.cisac.org/avr/, June 2026).
 * AVR+ asks for facts that an edit does not hold. Each missing one is named: nothing is guessed.
 */

export const AVR_CATEGORIES = [
  "ANI", "COM", "DOC", "FIL", "INF", "LIV", "MIN", "MUL", "NEW", "OTH", "REA", "SER", "SHO", "SHW", "SOP", "SPC", "SPE", "TRL",
] as const;
export const AVR_PROVIDER_ROLES = ["BR", "CA", "DS", "DI", "PR", "PU", "SO"] as const;
const CLASSIFICATIONS = ["O", "R", "D"] as const;
const SERIES_CATEGORIES: readonly string[] = ["MIN", "SER", "SOP"];

/** ISO 3166-1 countries, as listed by AVR+ 1.0. */
const COUNTRIES = new Set(
  (
    "AF AX AL DZ AS AD AO AI AQ AG AR AM AW AU AT AZ BS BH BD BB BY BE BZ BJ BM BT BO BQ BA BW BV BR IO BN BG BF BI CV KH CM CA KY CF TD " +
    "CL CN CX CC CO KM CG CD CK CR CI HR CU CW CY CZ DK DJ DM DO EC EG SV GQ ER EE SZ ET FK FO FJ FI FR GF PF TF GA GM GE DE GH GI GR GL " +
    "GD GP GU GT GG GN GW GY HT HM VA HN HK HU IS IN ID IR IQ IE IM IL IT JM JP JE JO KZ KE KI KP KR KW KG LA LV LB LS LR LY LI LT LU MO " +
    "MG MW MY MV ML MT MH MQ MR MU YT MX FM MD MC MN ME MS MA MZ MM NA NR NP NL NC NZ NI NE NG NU NF MK MP NO OM PK PW PS PA PG PY PE PH " +
    "PN PL PT PR QA RE RO RU RW BL SH KN LC MF PM VC WS SM ST SA SN RS SC SL SG SX SK SI SB SO ZA GS SS ES LK SD SR SJ SE CH SY TW TJ TZ " +
    "TH TL TG TK TO TT TN TR TM TC TV UG UA AE GB US UM UY UZ VU VE VN VG VI WF EH YE ZM ZW"
  ).split(" "),
);

/** Codes of CISAC societies, as listed by AVR+ 1.0. 101 is SOCAN, 099 is "no society". */
const SOCIETY_RANGES = [
  [0, 99], [101, 164], [166, 210], [212, 280], [282, 366], [555, 555], [590, 592], [635, 635], [658, 658], [672, 672],
  [700, 705], [707, 708], [710, 710], [758, 758], [775, 794], [888, 888],
] as const;
const isSociety = (code: string) =>
  /^\d{3}$/.test(code) && SOCIETY_RANGES.some(([from, to]) => Number(code) >= from && Number(code) <= to);

const share = z.number().min(0).max(100);
const partySchema = z
  .strictObject({
    /** Family name, or the whole name of a company. */
    lastName: z.string().trim().min(1).max(90),
    firstName: z.string().trim().min(1).max(45).optional(),
    role: z.enum(["A", "AD", "AM", "AR", "C", "CA", "E", "ES", "PA", "PR", "SA", "SE", "SR", "TR"]),
    /** IPI name number. */
    ipi: z.string().regex(/^\d{9,11}$/).optional(),
    society: z.string().refine(isSociety, "unknown CISAC society code (SOCAN is 101)"),
    performing: share.optional(),
    mechanical: share.optional(),
  })
  .refine((party) => party.performing !== undefined || party.mechanical !== undefined, "give a performing or a mechanical share");

const sumOf = (values: Array<number | undefined>) => values.reduce<number>((sum, value) => sum + (value ?? 0), 0);

/** What a person adds to a cue for AVR+. Kept on this computer, like the timecodes. */
export const avrCueSchema = z.strictObject({
  /** B background, U bumper, C closing theme, F featured, L logo, O opening theme, S segment theme. */
  usage: z.enum(["B", "U", "C", "F", "L", "O", "S"]).optional(),
  /** I instrumental, V vocal. */
  type: z.enum(["I", "V"]).optional(),
  work: z
    .strictObject({
      /** C commissioned, L library, P pre-existing, D public domain, V video, U unspecified. */
      source: z.enum(["C", "L", "P", "D", "V", "U"]),
      /** Where these shares apply: "+2136" is the world, "+2136-840" the world without the United States. */
      territory: z.string().regex(/^\+[0-9]{3,4}([-+][0-9]{3,4})*$/),
      parties: z.array(partySchema).min(1),
    })
    .refine(({ parties }) => new Set(parties.map((party) => JSON.stringify(party))).size === parties.length, "the same party is there twice")
    .refine(
      // Hundredths added as floats can land just above 100.
      ({ parties }) => sumOf(parties.map((p) => p.performing)) <= 100.001 && sumOf(parties.map((p) => p.mechanical)) <= 100.001,
      "the shares of one right add up to more than 100",
    )
    .optional(),
});

const USAGE: Record<CueUsageType, { usage?: string; type?: string }> = {
  main_title: { usage: "O" },
  end_title: { usage: "C" },
  visual_vocal: { usage: "F", type: "V" },
  visual_instrumental: { usage: "F", type: "I" },
  background_vocal: { usage: "B", type: "V" },
  background_instrumental: { usage: "B", type: "I" },
  // "Logo or bumper" here, two different codes in AVR+.
  logo_bumper: {},
  other: {},
};

/** What the person gives on the command line, as written. */
export type AvrFacts = {
  category?: string;
  duration?: string;
  year?: string;
  firstRelease?: string;
  countries?: string;
  season?: string;
  role?: string;
  provider?: string;
  email?: string;
  preparedBy?: string;
  reference?: string;
  classification?: string;
  date?: string;
};

export type AvrResult =
  /** `worksLeftOut`: numbers of the cues whose composer or ISWC is known here but cannot be written without the shares. */
  { ok: true; avr: Record<string, unknown>; worksLeftOut: number[] } | { ok: false; problems: string[] };

const clean = (value: string | null | undefined) => value?.replace(/\s+/g, " ").trim() || undefined;
const isOneOf = (list: readonly string[], value: string) => list.includes(value);

/** HH:MM:SS, which stops before 24 hours. */
function clock(seconds: number): string | null {
  if (seconds >= 86_400) return null;
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map((part) => String(part).padStart(2, "0")).join(":");
}

/** AVR+ only takes HH:MM:SS:FF. Any other notation is left out rather than converted. */
function timecode(value: string | null | undefined): string | undefined {
  const written = value?.trim().replace(";", ":") ?? "";
  return /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d:\d{2}$/.test(written) ? written : undefined;
}

function recordingOf(cue: CueItem): Record<string, unknown> | undefined {
  const isrc = cue.isrc?.toUpperCase().replace(/[^A-Z0-9]/g, "") ?? "";
  const artist = clean(cue.artist);
  const recording = {
    ...(/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(isrc) ? { isrc } : {}),
    ...(artist && artist.length <= 90 ? { recordingArtists: [{ lastName: artist }] } : {}),
  };
  return Object.keys(recording).length > 0 ? recording : undefined;
}

function workOf(cue: CueItem): Record<string, unknown> | undefined {
  const work = cue.avr?.work;
  if (!work) return undefined;
  const iswc = normalizeIswc(cue.iswc)?.replace(/[^T\d]/g, "");
  return {
    originalTitle: clean(cue.cueTitle),
    source: work.source,
    ...(iswc ? { preferredIswc: iswc } : {}),
    shareTerritories: [
      {
        territoryExpression: work.territory,
        type: "OWN",
        interestedParties: work.parties.map((party) => ({
          lastName: clean(party.lastName),
          ...(party.firstName ? { firstName: clean(party.firstName) } : {}),
          role: party.role,
          ...(party.ipi ? { nameNumber: Number(party.ipi) } : {}),
          shares: (
            [
              ["PER", party.performing],
              ["MEC", party.mechanical],
            ] as const
          ).flatMap(([typeOfRight, percentage]) =>
            percentage === undefined ? [] : [{ affiliationSociety: party.society, typeOfRight, percentage }],
          ),
        })),
      },
    ],
  };
}

/** `today`: the day written on the cue sheet, unless another one is given. */
export function buildAvrCueSheet(sheet: CueSheetDocument, facts: AvrFacts, today: string): AvrResult {
  const problems: string[] = [];
  const need = (value: string | undefined, flag: string, what: string): string => {
    const given = clean(value);
    if (!given) problems.push(`--${flag} is missing: ${what}`);
    return given ?? "";
  };
  const code = (value: string | undefined, flag: string, what: string, allowed: readonly string[]): string => {
    const given = need(value, flag, `${what} (${allowed.join(", ")})`).toUpperCase();
    if (given && !isOneOf(allowed, given)) problems.push(`--${flag} "${given}" is not one of ${allowed.join(", ")}`);
    return given;
  };
  const day = (value: string | undefined, flag: string): string | undefined => {
    const iso = parseIsoDate(value);
    if (value !== undefined && !iso) problems.push(`--${flag} must be written YYYY-MM-DD`);
    return iso ?? undefined;
  };

  const category = code(facts.category, "category", "kind of production", AVR_CATEGORIES);
  const duration = need(facts.duration, "duration", "length of the whole production, HH:MM:SS");
  if (duration && !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(duration)) problems.push("--duration must be written HH:MM:SS");
  const countries = [...new Set(need(facts.countries, "country", "where it was produced (CA, or CA,FR)").toUpperCase().split(/[\s,]+/).filter(Boolean))];
  for (const country of countries) {
    if (!COUNTRIES.has(country)) problems.push(`--country "${country}" is not a two-letter country code`);
  }
  const firstRelease = day(facts.firstRelease, "first-release");
  const year = facts.year === undefined ? undefined : Number(facts.year);
  if (year !== undefined && !(Number.isInteger(year) && year >= 1900 && year <= 2100)) problems.push("--year must be a year, such as 2026");
  // The air date of the sheet can be a rerun: it does not replace them.
  if (facts.year === undefined && facts.firstRelease === undefined) problems.push("--year (of production) or --first-release is missing");

  const role = code(facts.role, "role", "who provides the cue sheet: PR is the production company, BR the broadcaster", AVR_PROVIDER_ROLES);
  const provider = need(facts.provider ?? sheet.producerName ?? undefined, "provider", "name of the company that provides the cue sheet");
  const email = need(facts.email, "email", "address to write to about this cue sheet");
  if (email && !z.email().safeParse(email).success) problems.push("--email is not an email address");
  const preparedBy = need(facts.preparedBy, "prepared-by", "name of the person who prepared it");
  const reference = need(facts.reference, "reference", "your own number for this cue sheet");
  const classification = code(facts.classification ?? "O", "classification", "O original, R revision, D draft", CLASSIFICATIONS);
  const date = day(facts.date, "date") ?? today;

  const season = clean(facts.season);
  const episodeTitle = clean(sheet.episodeTitle);
  const episodeNumber = clean(sheet.episodeNumber);
  const isSeries = Boolean(season || episodeTitle || episodeNumber);
  if (!isSeries && isOneOf(SERIES_CATEGORIES, category)) {
    problems.push(`category ${category} needs an episode: fill episodeTitle or episodeNumber in the cue sheet, or give --season`);
  }
  const totalMusicDuration = clock(sheet.cues.reduce((sum, cue) => sum + cue.durationSeconds, 0));
  if (!totalMusicDuration) problems.push("the music adds up to 24 hours or more, which AVR+ cannot write");

  const worksLeftOut: number[] = [];
  const cues = sheet.cues.map((cue, index) => {
    const number = index + 1;
    const usage = cue.avr?.usage ?? USAGE[cue.usageType].usage;
    const type = cue.avr?.type ?? USAGE[cue.usageType].type;
    const toAdd = [
      ...(usage ? [] : ['"usage": "L" (logo), "U" (bumper), "B", "C", "F", "O" or "S"']),
      ...(type ? [] : ['"type": "I" (instrumental) or "V" (vocal)']),
    ];
    if (toAdd.length > 0) problems.push(`cue ${number} "${clean(cue.cueTitle)}": add to its "avr" block ${toAdd.join(" and ")}`);
    const cueDuration = clock(cue.durationSeconds);
    if (!cueDuration) problems.push(`cue ${number}: a cue must be shorter than 24 hours`);
    const [timeIn, timeOut] = [timecode(cue.timecodeIn), timecode(cue.timecodeOut)];
    const workInformation = workOf(cue);
    if (!workInformation && (cue.composer || cue.iswc || cue.publisherName)) worksLeftOut.push(number);
    const recordingInformation = recordingOf(cue);
    return {
      sequenceNumber: number,
      cueTitle: clean(cue.cueTitle),
      unknownCueTitle: false,
      cueDuration,
      ...(timeIn && timeOut ? { timeIn, timeOut } : {}),
      cueUsage: usage,
      cueType: type,
      ...(workInformation ? { workInformation } : {}),
      ...(recordingInformation ? { recordingInformation } : {}),
    };
  });
  if (problems.length > 0) return { ok: false, problems };

  const network = clean(sheet.broadcaster);
  return {
    ok: true,
    worksLeftOut,
    avr: {
      productionInformation: {
        isSeries,
        productionCategory: category,
        productionTitle: clean(sheet.productionTitle),
        ...(episodeTitle ? { episodeTitle } : {}),
        ...(episodeNumber ? { episodeNumber } : {}),
        ...(season ? { seasonNumber: season } : {}),
        productionDuration: duration,
        totalMusicDuration,
        version: false,
        ...(year === undefined ? {} : { yearOfProduction: year }),
        ...(firstRelease ? { firstReleaseDate: firstRelease } : {}),
        countriesOfProduction: countries,
        ...(network ? { networkStationVod: network } : {}),
      },
      cuesInformation: cues,
      cueSheetInformation: {
        cueSheetClassification: classification,
        cueSheetProviderRole: role,
        cueSheetProvider: provider,
        cueSheetProviderEmail: email,
        cueSheetPreparedBy: preparedBy,
        cueSheetSource: role,
        submitOrRevisionDate: date,
        cueSheetProviderReference: reference,
      },
    },
  };
}
