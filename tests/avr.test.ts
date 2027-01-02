import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { submitCueSheet } from "../src/client.js";
import { buildAvrCueSheet, type AvrFacts } from "../src/cue/avr.js";
import { cueSheetDocumentSchema } from "../src/types.js";

const root = mkdtempSync(join(tmpdir(), "palindrom-avr-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const facts: AvrFacts = {
  category: "ser",
  duration: "00:42:00",
  year: "2026",
  countries: "ca, FR",
  role: "PR",
  provider: "Productions du Fleuve",
  email: "musique@fleuve.test",
  preparedBy: "Camille Roy",
  reference: "PF-103",
};
const work = {
  source: "C",
  territory: "+2136",
  parties: [
    { lastName: "Roy", firstName: "Camille", role: "C", ipi: "00123456789", society: "101", performing: 50, mechanical: 50 },
    { lastName: "Éditions du Quai", role: "E", society: "101", performing: 50, mechanical: 50 },
  ],
};
const cue = { cueTitle: "Marée basse", usageType: "background_instrumental", durationSeconds: 75 };
const sheet = (cues: object[] = [cue], more: object = {}) =>
  cueSheetDocumentSchema.parse({ productionTitle: "Le Phare", episodeTitle: "La brume", broadcaster: "Télé-Québec", cues, ...more });
const build = (cues?: object[], changes: AvrFacts = {}, more?: object) => buildAvrCueSheet(sheet(cues, more), { ...facts, ...changes }, "2027-01-01");
const built = (...args: Parameters<typeof build>) => {
  const result = build(...args);
  if (!result.ok) throw new Error(result.problems.join("\n"));
  return result as unknown as { worksLeftOut: number[]; avr: { productionInformation: object; cuesInformation: Array<Record<string, unknown>> } };
};
const problems = (...args: Parameters<typeof build>) => {
  const result = build(...args);
  return result.ok ? [] : result.problems;
};

describe("AVR+ export", () => {
  it("writes the production, the cues and who prepared them", () => {
    expect(built().avr).toEqual({
      productionInformation: {
        isSeries: true,
        productionCategory: "SER",
        productionTitle: "Le Phare",
        episodeTitle: "La brume",
        productionDuration: "00:42:00",
        totalMusicDuration: "00:01:15",
        version: false,
        yearOfProduction: 2026,
        countriesOfProduction: ["CA", "FR"],
        networkStationVod: "Télé-Québec",
      },
      cuesInformation: [
        { sequenceNumber: 1, cueTitle: "Marée basse", unknownCueTitle: false, cueDuration: "00:01:15", cueUsage: "B", cueType: "I" },
      ],
      cueSheetInformation: {
        cueSheetClassification: "O",
        cueSheetProviderRole: "PR",
        cueSheetProvider: "Productions du Fleuve",
        cueSheetProviderEmail: "musique@fleuve.test",
        cueSheetPreparedBy: "Camille Roy",
        cueSheetSource: "PR",
        submitOrRevisionDate: "2027-01-01",
        cueSheetProviderReference: "PF-103",
      },
    });
  });

  it("names every missing fact at once, and never takes the air date for the first release", () => {
    const result = buildAvrCueSheet(sheet([cue], { airDate: "2026-11-02" }), {}, "2027-01-01");
    const text = result.ok ? "" : result.problems.join("\n");
    for (const flag of ["category", "duration", "country", "year", "role", "provider", "email", "prepared-by", "reference"]) {
      expect(text).toContain(`--${flag}`);
    }
  });

  it("refuses codes, dates and lengths that AVR+ does not have", () => {
    expect(problems(undefined, { category: "FILM" })).toHaveLength(1);
    expect(problems(undefined, { countries: "CA,Québec" })).toHaveLength(1);
    expect(problems(undefined, { duration: "42:00" })).toHaveLength(1);
    expect(problems(undefined, { year: "26" })).toHaveLength(1);
    expect(problems(undefined, { firstRelease: "2026-02-30" })).toHaveLength(1);
    expect(problems(undefined, { email: "musique" })).toHaveLength(1);
    expect(problems([{ ...cue, durationSeconds: 86_400 }])).toHaveLength(2);
  });

  it("asks for an episode only for a series", () => {
    expect(problems(undefined, {}, { episodeTitle: null })).toHaveLength(1);
    expect(problems(undefined, { season: "2" }, { episodeTitle: null })).toEqual([]);
    expect(built(undefined, { category: "FIL" }, { episodeTitle: null }).avr.productionInformation).toMatchObject({ isSeries: false });
  });

  it("asks what the usage does not say: vocal or instrumental, logo or bumper", () => {
    const unclear = [{ ...cue, usageType: "main_title" }, { ...cue, usageType: "logo_bumper" }];
    const asked = problems(unclear);
    expect(asked).toHaveLength(2);
    expect(asked[0]).not.toContain('"usage"');
    expect(asked[1]).toMatch(/"usage".*"type"/);
    const answered = built([{ ...unclear[0], avr: { type: "V" } }, { ...unclear[1], avr: { usage: "L", type: "I" } }]);
    expect(answered.avr.cuesInformation).toMatchObject([{ cueUsage: "O", cueType: "V" }, { cueUsage: "L", cueType: "I" }]);
  });

  it("writes a work with its shares, and says which composers are left out without them", () => {
    const known = { ...cue, composer: "Camille Roy", iswc: "T-123.456.789-0" };
    const { avr, worksLeftOut } = built([{ ...known, avr: { work } }, known, cue]);
    expect(worksLeftOut).toEqual([2]);
    expect(avr.cuesInformation[1]).not.toHaveProperty("workInformation");
    expect(avr.cuesInformation[0]!.workInformation).toMatchObject({
      originalTitle: "Marée basse",
      source: "C",
      preferredIswc: "T1234567890",
      shareTerritories: [
        {
          territoryExpression: "+2136",
          type: "OWN",
          interestedParties: [
            {
              lastName: "Roy",
              nameNumber: 123456789,
              shares: [
                { affiliationSociety: "101", typeOfRight: "PER", percentage: 50 },
                { affiliationSociety: "101", typeOfRight: "MEC", percentage: 50 },
              ],
            },
            { lastName: "Éditions du Quai" },
          ],
        },
      ],
    });
  });

  it("refuses shares over 100, an unknown society, a party without a share and a misspelled field", () => {
    const [writer, publisher] = work.parties;
    const parties = (list: object[]) => () => sheet([{ ...cue, avr: { work: { ...work, parties: list } } }]);
    expect(parties([writer!, { ...publisher, performing: 51 }])).toThrow();
    expect(parties([{ ...writer, society: "100" }])).toThrow();
    expect(parties([{ lastName: "Roy", role: "C", society: "101" }])).toThrow();
    expect(parties([writer!, writer!])).toThrow();
    expect(() => sheet([{ ...cue, avr: { usages: "B" } }])).toThrow();
  });

  it("keeps timecodes it can write as they are, and the recording's own code", () => {
    const [full, other] = built([
      { ...cue, timecodeIn: "01:00:10:00", timecodeOut: "01:01:25;12", isrc: "caabc2600001", artist: "Les Marées", publisherOrLabel: "Un label" },
      { ...cue, timecodeIn: "75.5", timecodeOut: "01:01:25:00", isrc: "???" },
    ]).avr.cuesInformation;
    expect(full).toMatchObject({
      timeIn: "01:00:10:00",
      timeOut: "01:01:25:12",
      recordingInformation: { isrc: "CAABC2600001", recordingArtists: [{ lastName: "Les Marées" }] },
    });
    expect(JSON.stringify(full)).not.toContain("Un label");
    expect(other).not.toHaveProperty("timeOut");
    expect(other).not.toHaveProperty("recordingInformation");
  });

  it("never sends the AVR+ facts of a cue to Palindrom", async () => {
    let body = "";
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      body = String(init?.body);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    await submitCueSheet(sheet([{ ...cue, avr: { work } }]), { apiKey: "palindrom_producer_test", apiUrl: "https://app.palindrom.test", fetchImpl });
    expect(body).toContain("Marée basse");
    expect(body).not.toContain("parties");
  });
});

describe("palindrom cue export --format avr", () => {
  const input = join(root, "sheet.json");
  const run = (...args: string[]) => spawnSync("node_modules/.bin/tsx", ["src/cli.ts", "cue", "export", input, ...args], { encoding: "utf8" });
  const flags = [
    "--format", "avr", "--category", "SER", "--duration", "00:42:00", "--year", "2026", "--country", "CA", "--role", "PR",
    "--provider", "Productions du Fleuve", "--email", "musique@fleuve.test", "--prepared-by", "Camille Roy", "--reference", "PF-103",
  ];

  it("writes the file, or nothing when a fact is missing", () => {
    writeFileSync(input, JSON.stringify(sheet([{ ...cue, composer: "Camille Roy" }])));
    const out = join(root, "avr.json");
    const missing = run("--format", "avr", "--out", out);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("--category is missing");
    expect(() => readFileSync(out)).toThrow();

    const done = run(...flags, "--out", out);
    expect(done.status).toBe(0);
    expect(done.stderr).toContain("cue 1");
    expect(JSON.parse(readFileSync(out, "utf8"))).toHaveProperty("cueSheetInformation.cueSheetProviderReference", "PF-103");
  }, 30_000);

  it("still exports the CSV by default, and refuses AVR+ options with it", () => {
    writeFileSync(input, JSON.stringify(sheet()));
    expect(run().stdout).toContain("Marée basse");
    expect(run("--category", "SER").status).toBe(1);
  }, 30_000);
});
