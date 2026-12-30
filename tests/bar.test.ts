import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { askBarAnswers, type BarAnswers, quoteBar, readBarFlags, readNumber } from "../src/venue/bar.js";

const NONE: BarAnswers = { openDays: 3, months: 12, danceCapacity: 0, karaokeDays: 0, performerFees: 0, area: 0 };
const quote = (answers: Partial<BarAnswers>, today = "2026-12-30") => quoteBar({ ...NONE, ...answers }, { today, lang: "fr" });
const amounts = (answers: Partial<BarAnswers>) => quote(answers).licences.map(({ socan, resound }) => [socan, resound]);
const run = (...args: string[]) => spawnSync("pnpm", ["exec", "tsx", "src/cli.ts", "venue", "bar", ...args], { encoding: "utf8", input: "" });

describe("bars and clubs", () => {
  it("reads the dancing table, then adds 10 % for each 20 people above 100", () => {
    expect(amounts({ danceCapacity: 100, months: 6 })).toEqual([[356.76, 160.89]]);
    expect(amounts({ danceCapacity: 100, months: 6, openDays: 4 })).toEqual([[713.5, 321.77]]);
    expect(amounts({ danceCapacity: 100, months: 7 })).toEqual([[713.5, 321.77]]);
    expect(amounts({ danceCapacity: 100, openDays: 7 })).toEqual([[1427, 643.53]]);
    expect(amounts({ danceCapacity: 101 })).toEqual([[784.85, 353.95]]);
    expect(amounts({ danceCapacity: 120 })).toEqual([[784.85, 353.95]]);
    expect(amounts({ danceCapacity: 121 })).toEqual([[856.2, 386.12]]);
    expect(quote({ danceCapacity: 200 }).estimates.combinedTotalBeforeTaxes).toBe(1552.91);
  });

  it("counts karaoke, live musicians and background music, with their minimums", () => {
    expect(amounts({ karaokeDays: 3 })).toEqual([[205.2, 86.06]]);
    expect(amounts({ karaokeDays: 4 })).toEqual([[295.68, 124]]);
    expect(amounts({ performerFees: 1000 })).toEqual([[89.76, 0]]);
    expect(amounts({ performerFees: 20_000 })).toEqual([[600, 0]]);
    expect(amounts({ area: 50 })).toEqual([[94.51, 35]]);
    expect(amounts({ area: 200, openDays: 7 })).toEqual([[246, 223.53]]);
    expect(amounts({ area: 200, openDays: 7, months: 5 })).toEqual([[123, 93.08]]);
  });

  it("adds licences up, due on the next January 31", () => {
    const report = quote({ danceCapacity: 200, karaokeDays: 1 });
    expect(report.licences.map(({ id }) => id)).toEqual(["dancing", "karaoke"]);
    expect(report.estimates.combinedTotalBeforeTaxes).toBe(1844.17);
    expect(report.dueOn).toBe("2027-01-31");
    expect(quote({}, "2027-01-31").dueOn).toBe("2027-01-31");
    expect(quote({}, "2027-02-01").dueOn).toBe("2028-01-31");
  });

  it("reads amounts as people type them, and refuses the others", () => {
    expect(["12 000,50 $", "12,000.50", "12000", "0"].map(readNumber)).toEqual([12000.5, 12000.5, 12000, 0]);
    expect(["12.000", "-5", "abc", "", "1,2,3"].map(readNumber)).toEqual([null, null, null, null, null]);
  });

  it("asks again until the answer can be used", async () => {
    const typed = ["8", "3", "12", "200", "0", "0", "0"];
    const answers = await askBarAnswers("fr", async () => typed.shift()!);
    expect(answers).toEqual({ ...NONE, danceCapacity: 200 });
    expect(typed).toEqual([]);
  });

  it("never assumes what nobody said", () => {
    expect(() => readBarFlags({ "dance-capacity": "200" })).toThrow("--open-days and --months");
    expect(() => readBarFlags({ "karaoke-days": true })).toThrow("Invalid --karaoke-days");
    expect(readBarFlags({ "karaoke-days": "2" }).karaokeDays).toBe(2);
  });

  it("runs from the command line", { timeout: 30_000 }, () => {
    const report = JSON.parse(run("--open-days", "3", "--months", "12", "--dance-capacity", "200", "--today", "2026-12-30", "--json").stdout);
    expect(report.estimates.combinedTotalBeforeTaxes).toBe(1552.91);
    const text = run("--karaoke-days", "2", "--lang", "fr", "--today", "2026-12-30").stdout;
    expect(text).toContain("Karaoké");
    expect(text).toContain("31 janvier 2027");
    expect(run("--karaoke-day", "2").stderr).toContain("Unknown option --karaoke-day");
    expect(run().stderr).toContain("--open-days");
  });
});
