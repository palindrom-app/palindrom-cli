import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { detectProfileFromApiKey, submitCueSheet, submitVenueConcerts } from "../src/client.js";
import { handleJsonRpcMessage } from "../src/mcp/server.js";
import { parseBoxOfficeReportCsv } from "../src/venue/report.js";

const tempDir = mkdtempSync(join(tmpdir(), "palindrom-cli-test-"));
afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

const TUXEDO_REPORT = `Nom de l'acheteur,Courriel acheteur,Date du spectacle,Heure,Artiste,Recettes hors taxes
Jean Tremblay,jean@exemple.ca,2026-10-10,20:00,Klô Pelgag,"1 200,00 $"
Marie Gagnon,marie@exemple.ca,2026-10-10,20:00,Klô Pelgag,"800,00 $"
Paul Roy,paul@exemple.ca,2026-12-30,20:00,Spectacle Futur,"500,00 $"
`;

describe("venue box-office parser (zero PII + SOCAN Tariff 4.A)", () => {
  it("strips buyer PII, aggregates past concerts, skips upcoming shows, and estimates Tariff 4.A + Ré:Sonne", () => {
    const res = parseBoxOfficeReportCsv(TUXEDO_REPORT, { today: "2026-10-20" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const serialized = JSON.stringify(res.report);
    expect(serialized).not.toContain("Jean Tremblay");
    expect(serialized).not.toContain("jean@exemple.ca");

    expect(res.report.taxes).toBe("excluded");
    expect(res.report.upcoming).toBe(1);
    expect(res.report.concerts).toEqual([
      {
        artist: "Klô Pelgag",
        performedOn: "2026-10-10",
        startTime: "20:00",
        amountBeforeTaxes: 2000,
        isFree: false,
        promoter: null,
      },
    ]);
    // 3% of $2,000 = $60.00 (> $49.93 min) + $15.00 Ré:Sonne = $75.00
    expect(res.report.estimates).toEqual({
      socanTariff4ATotal: 60,
      resoundTotal: 15,
      combinedTotalBeforeTaxes: 75,
      currency: "CAD",
    });
  });

  it("strips Québec taxes (14.975%) only when explicitly confirmed and waives Ré:Sonne for association members", () => {
    const csv = `Date,Spectacle,Recettes\n2026-10-10,Ariane Roy,1149.75\n`;
    const res = parseBoxOfficeReportCsv(csv, {
      today: "2026-10-20",
      taxesIncluded: true,
      associationMember: true,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.report.concerts[0]?.amountBeforeTaxes).toBe(1000);
    // 3% of $1,000 = $30 -> minimum $49.93, Ré:Sonne $0
    expect(res.report.estimates.socanTariff4ATotal).toBe(49.93);
    expect(res.report.estimates.resoundTotal).toBe(0);
  });
});

describe("API key profile detection & role-scoped MCP isolation", () => {
  it("detects profile from key prefix and refuses mismatched keys before any network call", async () => {
    expect(detectProfileFromApiKey("palindrom_producer_abc")).toBe("producer");
    expect(detectProfileFromApiKey("palindrom_venue_xyz")).toBe("venue");
    expect(detectProfileFromApiKey("palindrom_live_123")).toBeNull();

    const wrongCue = await submitCueSheet(
      {
        productionTitle: "Test",
        episodeTitle: null,
        episodeNumber: null,
        broadcaster: null,
        airDate: null,
        territory: "CA",
        socanSubmittedOn: null,
        cues: [
          {
            cueNumber: "1",
            cueTitle: "Thème",
            iswc: null,
            composer: null,
            publisherName: null,
            usageType: "main_title",
            durationSeconds: 30,
            declaredShare: null,
          },
        ],
      },
      { apiKey: "palindrom_venue_wrong", apiUrl: "http://localhost:3000" },
    );
    expect(wrongCue).toMatchObject({ ok: false, status: 401 });

    const wrongVenue = await submitVenueConcerts(
      [{ artist: "Test", performedOn: "2026-10-10", startTime: "20:00", amountBeforeTaxes: 1000, isFree: false }],
      { apiKey: "palindrom_producer_wrong", apiUrl: "http://localhost:3000" },
    );
    expect(wrongVenue).toMatchObject({ ok: false, status: 401 });
  });

  it("isolates MCP tools strictly by profile (producer vs venue)", async () => {
    const prodList = (await handleJsonRpcMessage("producer", { jsonrpc: "2.0", id: 1, method: "tools/list" })) as {
      result: { tools: Array<{ name: string }> };
    };
    const prodNames = prodList.result.tools.map((t) => t.name);
    expect(prodNames).toEqual([
      "palindrom_cue_extract",
      "palindrom_cue_validate",
      "palindrom_cue_export_csv",
      "palindrom_cue_submit",
    ]);

    const venueList = (await handleJsonRpcMessage("venue", { jsonrpc: "2.0", id: 2, method: "tools/list" })) as {
      result: { tools: Array<{ name: string }> };
    };
    const venueNames = venueList.result.tools.map((t) => t.name);
    expect(venueNames).toEqual(["palindrom_venue_parse_report", "palindrom_venue_submit"]);

    // Cross-profile tool call is blocked.
    const cross = (await handleJsonRpcMessage("venue", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "palindrom_cue_extract", arguments: { filePath: "/tmp/x.edl" } },
    })) as { result: { isError: boolean } };
    expect(cross.result.isError).toBe(true);

    // Real local file extraction via MCP tool works cleanly.
    const csvPath = join(tempDir, "box-office.csv");
    writeFileSync(csvPath, TUXEDO_REPORT, "utf8");
    const parsed = (await handleJsonRpcMessage("venue", {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "palindrom_venue_parse_report", arguments: { filePath: csvPath, today: "2026-10-20" } },
    })) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(parsed.result.isError).toBe(false);
    const body = JSON.parse(parsed.result.content[0]!.text) as { concerts: unknown[] };
    expect(body.concerts).toHaveLength(1);
  });
});
