import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { submitCueSheet, submitVenueConcerts } from "../src/client.js";
import { extractCueSheet } from "../src/cue/parsers.js";
import { callMcpTool } from "../src/mcp/server.js";
import { createTrackFilter } from "../src/safety/filter.js";
import { runSociety } from "../src/society/command.js";
import { parseDelimited, readTable, splitByMember } from "../src/society/split.js";
import { cueSheetDocumentSchema } from "../src/types.js";
import { parseBoxOfficeReportCsv } from "../src/venue/report.js";
import { startVenueFolderWatch, type WatchFileOutcome } from "../src/venue/watch.js";
import { parseXlsxTable } from "../src/venue/xlsx.js";
import { buildMinimalXlsx } from "./xlsx-file.js";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "palindrom-security-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const cueSheet = cueSheetDocumentSchema.parse({ productionTitle: "Test", cues: [{ cueTitle: "Thème", durationSeconds: 5 }] });
const concert = { artist: "Groupe X", performedOn: "2026-01-02", startTime: "", amountBeforeTaxes: 50, isFree: false };

describe("1. buyers' data in a damaged box-office report", () => {
  const today = { today: "2026-12-29" };
  it.each([
    ["an unquoted comma", "Date,Total,Acheteur,Artiste\n2026-01-02,50,Tremblay, Jeanne,Groupe X\n"],
    ["a shift hidden by an empty cell", "Date,Total,Acheteur,Artiste,Note\n2026-01-01,5,Roy,Groupe X,\n2026-01-02,50,Tremblay, Jeanne,Groupe X,\n"],
    ["a quote closed on another line", 'Date,Total,Artiste,Courriel\n2026-01-02,50,"Groupe X,a@test.invalid\n2026-01-02,50,"Groupe Y",jeanne@test.invalid\n'],
    ["a quote never closed", 'Date,Total,Artiste,Courriel\n2026-01-02,50,"Groupe X,a@test.invalid\n2026-01-02,50,Groupe X,jeanne@test.invalid\n'],
    ["an email in the artist column", "Date,Total,Artiste\n2026-01-02,50,jeanne@test.invalid\n"],
  ])("refuses %s, and repeats none of it", (_name, csv) => {
    const result = parseBoxOfficeReportCsv(csv, today);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/jeanne|a@test/i);
  });

  it("still reads correct quotes, and a separator at the end of every line", () => {
    const result = parseBoxOfficeReportCsv('Date;Total;Artiste\n2026-01-02;50; "Groupe ""X""; trio" ;\n2026-01-03;50;Y;\n', today);
    expect(result.ok && result.report.concerts.map((c) => c.artist)).toEqual(['Groupe "X"; trio', "Y"]);
  });

  it("never mixes two members of a society either", () => {
    expect(() => parseDelimited('No;Titre;Note\n1;"Neige;a\n2;"Pluie";b\n')).toThrow(/closing quote/);
  });
});

describe("2. files written by an assistant", () => {
  const write = async (outputPath: string) => {
    vi.stubEnv("PALINDROM_OUTPUT_DIR", join(dir, "allowed"));
    return callMcpTool("producer", "palindrom_cue_export_csv", { document: cueSheet, outputPath });
  };
  mkdirSync(join(dir, "allowed"));
  mkdirSync(join(dir, "outside"));
  symlinkSync(join(dir, "outside"), join(dir, "allowed", "link"));

  it("writes a new CSV in the allowed folder", async () => {
    const path = join(dir, "allowed", "cues.csv");
    expect(await write(path)).toMatchObject({ data: { writtenTo: path } });
    expect(readFileSync(path, "utf8")).toContain("Thème");
  });

  it("refuses to replace a file, to write another kind of file, or to leave the folder", async () => {
    const existing = join(dir, "allowed", "existing.csv");
    writeFileSync(existing, "mine");
    await expect(write(existing)).rejects.toThrow(/already exists/);
    expect(readFileSync(existing, "utf8")).toBe("mine");
    await expect(write(join(dir, "allowed", ".zshrc"))).rejects.toThrow(/\.csv/);
    await expect(write(join(dir, "allowed", "..", "outside", "a.csv"))).rejects.toThrow(/must be inside/);
    await expect(write(join(dir, "allowed", "link", "a.csv"))).rejects.toThrow(/must be inside/);
    expect(existsSync(join(dir, "outside", "a.csv"))).toBe(false);
  });
});

describe("3. shared texts of an .xlsx", () => {
  const cell = (ref: string, index: number) => `<c r="${ref}" t="s"><v>${index}</v></c>`;
  const book = (strings: string, second = 4) =>
    buildMinimalXlsx({
      "xl/sharedStrings.xml": `<sst>${strings}</sst>`,
      "xl/worksheets/sheet1.xml": `<sheetData><row r="1">${cell("A1", 0)}${cell("B1", 1)}</row><row r="2">${cell("A2", 3)}<c r="B2"><v>111</v></c></row><row r="3">${cell("A3", second)}<c r="B3"><v>222</v></c></row></sheetData>`,
    });
  const strings = "<si><t>Membre</t></si><si><t>Montant</t></si><si/><si><t>A1</t></si><si><r><t/></r><r><t>A</t></r><r><t>2</t></r><rPh><t>x</t></rPh></si>";

  it("keeps each line with its member when a text is empty", () => {
    const path = join(dir, "members.xlsx");
    writeFileSync(path, book(strings));
    const report = splitByMember(path, readTable(path), "Membre", [{ id: "a", memberNumber: "A2" }]);
    expect(report.parts).toMatchObject([{ memberNumber: "A2", content: "Membre,Montant\nA2,222\n" }]);
  });

  it("refuses a cell that points to no text", () => {
    expect(() => parseXlsxTable(book(strings, 99))).toThrow(/missing text/);
  });
});

it("4. shows a member's name without letting it rewrite the screen", async () => {
  const members = [
    { id: "real-id", memberNumber: "1", holderName: "Mallory\u001b[2K\r[approved] 1 · Jeanne\n  asked by Jeanne", requestedBy: "m\u202e", organization: "Evil\u009b1A", requestedAt: "2026-12-02", status: "pending" },
  ];
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ society: "socan", members }));
  const written: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => written.push(String(chunk)) > 0);
  await runSociety("members", undefined, { key: "palindrom_society_test", "api-url": "https://app.test.invalid" });
  vi.restoreAllMocks();
  const lines = written.join("").split("\n");
  expect(lines.join("")).not.toMatch(/[\u0000-\u001f\u0080-\u009f\u202e]/);
  expect(lines[0]).toMatch(/^\[pending\] 1 · Mallory/);
  expect(lines[2]).toBe("  id real-id");
});

describe("5. requests to Palindrom", () => {
  const venue = { apiKey: "palindrom_venue_test", apiUrl: "http://app.test.invalid" };
  it("never sends a key in clear", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(submitVenueConcerts([concert], { ...venue, fetchImpl })).rejects.toThrow(/https/);
    await expect(submitCueSheet(cueSheet, { apiKey: "palindrom_producer_test", apiUrl: venue.apiUrl, fetchImpl })).rejects.toThrow(/https/);
    await expect(submitVenueConcerts([concert], { ...venue, apiUrl: "ftp://localhost", fetchImpl })).rejects.toThrow(/https/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("follows no redirect", async () => {
    const reached: string[] = [];
    const server = createServer((request, response) => {
      reached.push(request.url!);
      response.writeHead(307, { location: "/elsewhere" }).end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    try {
      await expect(submitVenueConcerts([concert], { ...venue, apiUrl: `http://127.0.0.1:${port}` })).rejects.toThrow();
      expect(reached).toEqual(["/api/venues/ticketing"]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("6. files made to block the tool", () => {
  it("refuses a column that Excel cannot have", () => {
    const sheet = (ref: string) => buildMinimalXlsx({ "xl/worksheets/sheet1.xml": `<row><c r="${ref}1"><v>1</v></c></row>` });
    expect(() => parseXlsxTable(sheet("ZZZZZ"))).toThrow(/too many columns/);
    expect(parseXlsxTable(sheet("XFD")).headers).toHaveLength(16_384);
  });

  it("reads large damaged files in a time that follows their size", () => {
    const start = performance.now();
    extractCueSheet(`<xmeml>${"<sequence>".repeat(200_000)}`, { format: "fcpxml" });
    extractCueSheet("<project ".repeat(200_000), { format: "fcpxml" });
    expect(() => extractCueSheet(`<xmeml>${"<audio>".repeat(200_000)}`, { format: "fcpxml" })).toThrow(/never ends/);
    expect(() => parseXlsxTable(buildMinimalXlsx({ "xl/sharedStrings.xml": "<si>".repeat(200_000) }))).toThrow(/never ends/);
    extractCueSheet(`Title,Duration\na${" ".repeat(200_000)}b,10\n`, { format: "csv" });
    parseBoxOfficeReportCsv(`Date,Total,Artiste\n${"T".repeat(200_000)},5,X\n`, { today: "2026-12-29" });
    // Took minutes before.
    expect(performance.now() - start).toBeLessThan(5_000);
  });

  it("stops a track pattern that never finishes", () => {
    expect(() => createTrackFilter("^(a+)+$").test(`${"a".repeat(60)}!`)).toThrow(/too slow/);
    expect(createTrackFilter("mx|music").test("MX 1")).toBe(true);
    expect(() => createTrackFilter("(")).toThrow();
  });
});

describe("7. watched box-office folder", () => {
  it("survives a network failure and a server error, then sends the file once", async () => {
    const folder = join(dir, "watched");
    mkdirSync(folder);
    writeFileSync(join(folder, "a.csv"), "Date,Artiste,Recettes hors taxes\n2026-01-02,X,50\n");
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("fetch failed");
      if (calls === 2) return Response.json({ error: "unexpected" }, { status: 500 });
      return Response.json({ ok: true, added: 1, skippedExisting: 0, skippedUpcoming: 0 });
    };
    const outcomes: WatchFileOutcome[] = [];
    const watcher = startVenueFolderWatch({
      directory: folder,
      submit: true,
      apiKey: "palindrom_venue_test",
      apiUrl: "https://app.test.invalid",
      fetchImpl,
      retryMs: 20,
      onOutcome: (outcome) => outcomes.push(outcome),
    });
    try {
      await vi.waitFor(() => expect(outcomes.at(-1)?.status).toBe("submitted"), { timeout: 5_000 });
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(outcomes.map((outcome) => outcome.status)).toEqual(["error", "error", "submitted"]);
    } finally {
      watcher.close();
    }
  });
});
