import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseBoxOfficeReportCsv } from "../src/venue/report.js";
import { toSportsReport } from "../src/venue/sports.js";

const REPORT = `Acheteur,Date,Match,Recettes hors taxes
Jean Tremblay,2026-09-30,Lions c. Ours,"5 000,00 $"
Marie Gagnon,2026-11-14,Lions c. Loups,"22 500,00 $"
Paul Roy,2026-11-22,Tournoi gratuit,"0,00 $"
`;
const run = (...args: string[]) => spawnSync("pnpm", ["exec", "tsx", "src/cli.ts", ...args], { encoding: "utf8" });

describe("sports events", () => {
  it("uses the sports tariff, with one declaration per quarter", () => {
    const parsed = parseBoxOfficeReportCsv(REPORT, { today: "2026-12-30" });
    if (!parsed.ok) throw new Error(parsed.error);
    const report = toSportsReport(parsed.report);
    expect(report.events.map((event) => [event.socan, event.resound])).toEqual([[8, 2.4], [22.5, 10.8], [8, 5]]);
    expect(report.declarations).toEqual([
      { quarter: "2026-Q3", dueOn: "2026-10-30", events: 1, totalBeforeTaxes: 10.4 },
      { quarter: "2026-Q4", dueOn: "2027-01-30", events: 2, totalBeforeTaxes: 46.3 },
    ]);
    expect(report.estimates.combinedTotalBeforeTaxes).toBe(56.7);
    expect(JSON.stringify(report)).not.toContain("Tremblay");
  });

  it("runs from the command line, and is never sent as concerts", { timeout: 30_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "palindrom-sports-"));
    const file = join(dir, "matchs.csv");
    const out = join(dir, "sports.json");
    writeFileSync(file, REPORT);
    expect(run("venue", "parse", file, "--event", "sports", "--today", "2026-12-30", "--out", out).stdout).toContain("3 past sports events");
    expect(run("venue", "submit", out, "--key", "palindrom_venue_x").stderr).toContain("Invalid concerts JSON");
    expect(run("venue", "watch", dir, "--event", "sports").stderr).toContain("only estimated");
    expect(run("venue", "parse", file, "--event", "hockey").stderr).toContain("Invalid --event");
  });
});
