import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { detectProfileFromApiKey, submitCueSheet, submitVenueConcerts } from "../src/client.js";
import { handleJsonRpcMessage } from "../src/mcp/server.js";
import { parseBoxOfficeReportCsv, parseBoxOfficeReportFile } from "../src/venue/report.js";
import { scanVenueFolderOnce } from "../src/venue/watch.js";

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

/** Builds a minimal valid `.xlsx` ZIP buffer in-memory for testing zero-dependency Excel parsing. */
function buildMinimalXlsx(entries: Record<string, string>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, "utf8");
    const raw = Buffer.from(content, "utf8");
    const compressed = deflateRawSync(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);

    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

describe("Excel (.xlsx) box-office support & folder-watch mode", () => {
  it("parses .xlsx box-office reports locally with zero PII and Excel serial dates", () => {
    const xlsxBuf = buildMinimalXlsx({
      "xl/styles.xml": `<?xml version="1.0"?><styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData>
        <row r="1">
          <c r="A1" t="inlineStr"><is><t>Acheteur</t></is></c>
          <c r="B1" t="inlineStr"><is><t>Date du spectacle</t></is></c>
          <c r="C1" t="inlineStr"><is><t>Artiste</t></is></c>
          <c r="D1" t="inlineStr"><is><t>Recettes hors taxes</t></is></c>
        </row>
        <row r="2">
          <c r="A2" t="inlineStr"><is><t>Secret Buyer Name</t></is></c>
          <c r="B2" t="n" s="1"><v>46305</v></c>
          <c r="C2" t="inlineStr"><is><t>Les Louanges</t></is></c>
          <c r="D2" t="n"><v>2500</v></c>
        </row>
      </sheetData></worksheet>`,
    });

    const xlsxPath = join(tempDir, "tuxedo.xlsx");
    writeFileSync(xlsxPath, xlsxBuf);

    const res = parseBoxOfficeReportFile(xlsxPath, { today: "2026-10-20" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(JSON.stringify(res.report)).not.toContain("Secret Buyer Name");
    expect(res.report.taxes).toBe("excluded");
    expect(res.report.concerts).toHaveLength(1);
    expect(res.report.concerts[0]).toMatchObject({
      artist: "Les Louanges",
      performedOn: "2026-10-10",
      amountBeforeTaxes: 2500,
    });
  });

  it("refuses to auto-submit files with unknown tax inclusion in watch mode, while submitting clear pre-tax files", async () => {
    const watchDir = join(tempDir, "watch-folder");
    mkdirSync(watchDir, { recursive: true });
    writeFileSync(join(watchDir, "01-clear.csv"), TUXEDO_REPORT, "utf8");
    writeFileSync(join(watchDir, "02-ambiguous.csv"), "Date,Artiste,Recettes\n2026-10-10,Ariane Roy,1200\n", "utf8");

    const pushed: unknown[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      pushed.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ ok: true, added: 1, skippedExisting: 0, skippedUpcoming: 0 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const outcomes = await scanVenueFolderOnce({
      directory: watchDir,
      today: "2026-10-20",
      submit: true,
      apiKey: "palindrom_venue_testkey",
      apiUrl: "http://localhost:3000",
      fetchImpl: mockFetch,
    });

    expect(outcomes).toHaveLength(2);
    expect(outcomes[0]?.status).toBe("submitted");
    expect(outcomes[1]?.status).toBe("needs_tax_confirmation");
    expect(pushed).toHaveLength(1);
  });
});
