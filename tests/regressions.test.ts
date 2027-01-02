import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../src/cli.js";
import { addMediaTags } from "../src/cue/media.js";
import { normalizeCueUsageType, parseCueDurationSeconds, smpteToSeconds } from "../src/cue/normalize.js";
import { extractCueSheet, inferUsageFromContext, isIgnorableClip } from "../src/cue/parsers.js";
import { parsePremiereProject } from "../src/cue/premiere.js";
import { parseId3, readMusicTags } from "../src/cue/tags.js";
import { scanCueFolder } from "../src/cue/watch.js";
import { callMcpTool, handleJsonRpcMessage, listToolsForProfile } from "../src/mcp/server.js";
import { createMcpSession } from "../src/mcp/session.js";
import { readInputFile } from "../src/safety/files.js";
import { createTrackFilter } from "../src/safety/filter.js";
import { runSociety } from "../src/society/command.js";
import { folderSender } from "../src/society/send.js";
import { parseDelimited, readTable, splitByMember } from "../src/society/split.js";
import { cueSheetDocumentSchema, venueConcertsDocumentSchema } from "../src/types.js";
import { askBarAnswers, quoteBar, readBarFlags, readNumber } from "../src/venue/bar.js";
import { parseBoxOfficeReportCsv, parseBoxOfficeReportFile, parseTime } from "../src/venue/report.js";
import { processVenueReportFile, startVenueFolderWatch, type WatchFileOutcome } from "../src/venue/watch.js";
import { parseXlsxTable } from "../src/venue/xlsx.js";
import { buildMinimalXlsx } from "./xlsx-file.js";

const root = mkdtempSync(join(tmpdir(), "palindrom-regressions-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("CLI parseArgs", () => {
  it("does not swallow positional arguments after boolean flags", () => {
    expect(parseArgs(["venue", "parse", "--taxes-included", "rapport.csv"])).toEqual({
      positionals: ["venue", "parse", "rapport.csv"],
      flags: { "taxes-included": true },
    });
    expect(parseArgs(["society", "approve", "--json", "id1", "id2"])).toEqual({
      positionals: ["society", "approve", "id1", "id2"],
      flags: { json: true },
    });
    expect(parseArgs(["venue", "watch", "--submit", "--once", "./exports"])).toEqual({
      positionals: ["venue", "watch", "./exports"],
      flags: { submit: true, once: true },
    });
    expect(parseArgs(["venue", "parse", "--taxes-included=false", "rapport.csv"])).toEqual({
      positionals: ["venue", "parse", "rapport.csv"],
      flags: { "taxes-included": "false" },
    });
  });
});

describe("XLSX parsing regressions", () => {
  it("does not misclassify currency/accounting formats ([Red], [$CAD-C0C]) as dates", () => {
    const xlsx = buildMinimalXlsx({
      "xl/styles.xml": `<?xml version="1.0"?><styleSheet>
        <numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00 [$CAD-C0C];[Red]-#,##0.00 [$CAD-C0C]"/></numFmts>
        <cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs>
      </styleSheet>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData>
        <row r="1">
          <c r="A1" t="inlineStr"><is><t>Date</t></is></c>
          <c r="B1" t="inlineStr"><is><t>Artiste</t></is></c>
          <c r="C1" t="inlineStr"><is><t>Recettes hors taxes</t></is></c>
        </row>
        <row r="2">
          <c r="A2" t="n" s="1"><v>46305</v></c>
          <c r="B2" t="inlineStr"><is><t>Klô Pelgag</t></is></c>
          <c r="C2" t="n" s="2"><v>1500</v></c>
        </row>
      </sheetData></worksheet>`,
    });
    const path = join(root, "currency.xlsx");
    writeFileSync(path, xlsx);
    const res = parseBoxOfficeReportFile(path, { today: "2026-10-20" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.report.concerts).toHaveLength(1);
    expect(res.report.concerts[0]!.amountBeforeTaxes).toBe(1500);
  });

  it("preserves time-only and date+time serials so matinee and evening shows stay separate", () => {
    const xlsx = buildMinimalXlsx({
      "xl/styles.xml": `<?xml version="1.0"?><styleSheet>
        <cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="20"/></cellXfs>
      </styleSheet>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData>
        <row r="1">
          <c r="A1" t="inlineStr"><is><t>Date</t></is></c>
          <c r="B1" t="inlineStr"><is><t>Heure</t></is></c>
          <c r="C1" t="inlineStr"><is><t>Artiste</t></is></c>
          <c r="D1" t="inlineStr"><is><t>Recettes hors taxes</t></is></c>
        </row>
        <row r="2">
          <c r="A2" t="n" s="1"><v>46305</v></c>
          <c r="B2" t="n" s="2"><v>0.5833333333</v></c>
          <c r="C2" t="inlineStr"><is><t>Les Trois Accords</t></is></c>
          <c r="D2" t="n"><v>1000</v></c>
        </row>
        <row r="3">
          <c r="A3" t="n" s="1"><v>46305</v></c>
          <c r="B3" t="n" s="2"><v>0.8333333333</v></c>
          <c r="C3" t="inlineStr"><is><t>Les Trois Accords</t></is></c>
          <c r="D3" t="n"><v>2000</v></c>
        </row>
      </sheetData></worksheet>`,
    });
    const path = join(root, "two-shows.xlsx");
    writeFileSync(path, xlsx);
    const res = parseBoxOfficeReportFile(path, { today: "2026-10-20" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.report.concerts.map((c) => [c.startTime, c.amountBeforeTaxes])).toEqual([
      ["14:00", 1000],
      ["20:00", 2000],
    ]);
  });

  it("supports Excel date1904 workbooks and preserves duplicate headers for society splitByMember", () => {
    const xlsx1904 = buildMinimalXlsx({
      "xl/workbook.xml": `<?xml version="1.0"?><workbook><workbookPr date1904="1"/><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/styles.xml": `<?xml version="1.0"?><styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="22"/></cellXfs></styleSheet>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData>
        <row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Artiste</t></is></c><c r="C1" t="inlineStr"><is><t>Recettes hors taxes</t></is></c></row>
        <row r="2"><c r="A2" t="n" s="1"><v>44843.8333333333</v></c><c r="B2" t="inlineStr"><is><t>A</t></is></c><c r="C2" t="n"><v>500</v></c></row>
      </sheetData></worksheet>`,
    });
    const p1 = join(root, "1904.xlsx");
    writeFileSync(p1, xlsx1904);
    const r1 = parseBoxOfficeReportFile(p1, { today: "2026-10-20" });
    expect(r1.ok && r1.report.concerts[0]).toMatchObject({ performedOn: "2026-10-10", startTime: "20:00" });

    const dupXlsx = buildMinimalXlsx({
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData>
        <row r="1"><c r="A1" t="inlineStr"><is><t>No membre</t></is></c><c r="B1" t="inlineStr"><is><t>No membre</t></is></c></row>
        <row r="2"><c r="A2" t="inlineStr"><is><t>1</t></is></c><c r="B2" t="inlineStr"><is><t>2</t></is></c></row>
      </sheetData></worksheet>`,
    });
    const p2 = join(root, "dup.xlsx");
    writeFileSync(p2, dupXlsx);
    expect(() => splitByMember(p2, readTable(p2), "No membre", [])).toThrow(/Several columns/);
  });

  it("reads ZIP64 .xlsx archives (ZIP64 EOCD + ZIP64 extra fields)", () => {
    const sheetXml = Buffer.from(
      `<?xml version="1.0"?><worksheet><sheetData>
        <row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Artiste</t></is></c><c r="C1" t="inlineStr"><is><t>Recettes hors taxes</t></is></c></row>
        <row r="2"><c r="A2" t="inlineStr"><is><t>2026-10-10</t></is></c><c r="B2" t="inlineStr"><is><t>ZIP64 Band</t></is></c><c r="C2" t="n"><v>1250</v></c></row>
      </sheetData></worksheet>`,
      "utf8",
    );
    const name = Buffer.from("xl/worksheets/sheet1.xml", "utf8");
    const lfh = Buffer.alloc(30 + name.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(45, 4);
    lfh.writeUInt32LE(0xffffffff, 18);
    lfh.writeUInt32LE(0xffffffff, 22);
    lfh.writeUInt16LE(name.length, 26);
    name.copy(lfh, 30);

    const cdOffset = lfh.length + sheetXml.length;
    const z64Extra = Buffer.alloc(28);
    z64Extra.writeUInt16LE(0x0001, 0);
    z64Extra.writeUInt16LE(24, 2);
    z64Extra.writeBigUInt64LE(BigInt(sheetXml.length), 4);
    z64Extra.writeBigUInt64LE(BigInt(sheetXml.length), 12);
    z64Extra.writeBigUInt64LE(0n, 20);

    const cd = Buffer.alloc(46 + name.length + z64Extra.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(45, 4);
    cd.writeUInt16LE(45, 6);
    cd.writeUInt32LE(0xffffffff, 20);
    cd.writeUInt32LE(0xffffffff, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(z64Extra.length, 30);
    cd.writeUInt32LE(0xffffffff, 42);
    name.copy(cd, 46);
    z64Extra.copy(cd, 46 + name.length);

    const z64EocdOffset = cdOffset + cd.length;
    const z64Eocd = Buffer.alloc(56);
    z64Eocd.writeUInt32LE(0x06064b50, 0);
    z64Eocd.writeBigUInt64LE(44n, 4);
    z64Eocd.writeUInt16LE(45, 12);
    z64Eocd.writeUInt16LE(45, 14);
    z64Eocd.writeBigUInt64LE(1n, 24);
    z64Eocd.writeBigUInt64LE(1n, 32);
    z64Eocd.writeBigUInt64LE(BigInt(cd.length), 40);
    z64Eocd.writeBigUInt64LE(BigInt(cdOffset), 48);

    const z64Locator = Buffer.alloc(20);
    z64Locator.writeUInt32LE(0x07064b50, 0);
    z64Locator.writeBigUInt64LE(BigInt(z64EocdOffset), 8);
    z64Locator.writeUInt32LE(1, 16);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(0xffffffff, 12);
    eocd.writeUInt32LE(0xffffffff, 16);

    const zip64 = Buffer.concat([lfh, sheetXml, cd, z64Eocd, z64Locator, eocd]);
    expect(parseXlsxTable(zip64).rows).toEqual([
      { Date: "2026-10-10", Artiste: "ZIP64 Band", "Recettes hors taxes": "1250" },
    ]);
  });
});

describe("venue report & bar regressions", () => {
  it("never double-strips taxes when the column already states hors taxes", () => {
    const csv = "Date,Artiste,Recettes hors taxes\n2026-10-10,Ariane Roy,1000\n";
    const res = parseBoxOfficeReportCsv(csv, { today: "2026-10-20", taxesIncluded: true });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.report.concerts[0]!.amountBeforeTaxes).toBe(1000);
  });

  it("decodes Windows-1252 CSV files and parses ISO timestamps, 8 PM, accounting negatives, and CAD suffixes", () => {
    const path = join(root, "win1252.csv");
    const content =
      "Date de l'événement;Interprète;Recettes hors taxes\n" +
      "2026/10/10 8 PM;Klô Pelgag;1 200,00 $ CAD\n" +
      "2026-10-10T20:00:00-04:00;Klô Pelgag;(200,00 $)\n" +
      "2026-10-10T14:00:00Z;Klô Pelgag;500.00 CAD\n";
    writeFileSync(path, Buffer.from(content, "latin1"));
    const res = parseBoxOfficeReportFile(path, { today: "2026-10-20" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.report.concerts.map((c) => [c.artist, c.startTime, c.amountBeforeTaxes])).toEqual([
      ["Klô Pelgag", "14:00", 500],
      ["Klô Pelgag", "20:00", 1000],
    ]);
    expect(parseTime("20:00:00Z")).toBe("20:00");
    expect(parseTime("8 PM")).toBe("20:00");
  });

  it("rejects invalid today date and does not misreport invalid calendar date as ambiguous", () => {
    expect(parseBoxOfficeReportCsv("Date,Artiste,Recettes\n2026-10-10,X,100\n", { today: "2026/10/20" }).ok).toBe(false);
    const csv = "Date,Artiste,Recettes hors taxes\n25/04/2026,A,100\n31/02/2026,B,50\n";
    const res = parseBoxOfficeReportCsv(csv, { today: "2026-10-20" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.report.concerts).toHaveLength(1);
    expect(res.report.skippedRows).toBe(1);
  });

  it("batches venue watch submissions over 200 concerts and polls periodically", async () => {
    const rows = Array.from({ length: 205 }, (_, i) => `2026-01-${String((i % 28) + 1).padStart(2, "0")},Artiste ${i},100`);
    const path = join(root, "big.csv");
    writeFileSync(path, `Date,Artiste,Recettes hors taxes\n${rows.join("\n")}\n`);
    const batchSizes: number[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { concerts: unknown[] };
      batchSizes.push(body.concerts.length);
      return Response.json({ ok: true, added: body.concerts.length, skippedExisting: 0, skippedUpcoming: 0 });
    };
    const outcome = await processVenueReportFile(path, {
      today: "2026-10-20",
      submit: true,
      apiKey: "palindrom_venue_test",
      apiUrl: "https://app.test.invalid",
      fetchImpl,
    });
    expect(batchSizes).toEqual([200, 5]);
    expect(outcome).toMatchObject({ status: "submitted", submission: { added: 205 } });

    const watchDir = join(root, "venue-poll");
    mkdirSync(watchDir, { recursive: true });
    const outcomes: WatchFileOutcome[] = [];
    const handle = startVenueFolderWatch({
      directory: watchDir,
      today: "2026-10-20",
      pollMs: 50,
      onOutcome: (o) => outcomes.push(o),
    });
    try {
      writeFileSync(join(watchDir, "late.csv"), "Date,Artiste,Recettes hors taxes\n2026-10-10,Poll Artist,500\n");
      await vi.waitFor(() => expect(outcomes.some((o) => o.file === "late.csv" && o.status === "parsed")).toBe(true), {
        timeout: 3_000,
      });
    } finally {
      handle.close();
    }
  });

  it("rejects karaokeDays > openDays and invalid today in venue bar", () => {
    expect(() => readBarFlags({ "open-days": "3", "karaoke-days": "5" })).toThrow(/cannot exceed/);
    expect(() =>
      quoteBar({ openDays: 3, months: 12, danceCapacity: 100, karaokeDays: 0, performerFees: 0, area: 0 }, { today: "bad", lang: "fr" }),
    ).toThrow(/Invalid --today/);
  });
});

describe("cue parsers, Premiere, watch, and audio tag regressions", () => {
  it("does not classify French 'et' as end_title, while keeping uppercase MT/ET codes", () => {
    expect(inferUsageFromContext("Musique et ambiances", "La Belle et la Bête.wav")).toBe("background_instrumental");
    expect(inferUsageFromContext("A1", "MT_Theme_Principal.wav")).toBe("main_title");
    expect(inferUsageFromContext("A1", "ET_Credits.wav")).toBe("end_title");
  });

  it("handles SMPTE fractional seconds (.5), drop-frame (;), and 0/24s rational durations", () => {
    expect(smpteToSeconds("00:01:02.5")).toBeCloseTo(62.5, 5);
    expect(smpteToSeconds("00:01:00;02", 29.97)! - smpteToSeconds("00:00:59;29", 29.97)!).toBeCloseTo(1001 / 30000, 4);
    expect(parseCueDurationSeconds("0/24s")).toBe(0);
    expect(parseCueDurationSeconds("00:00:00:05", 24)).toBe(1);
  });

  it("skips muted clips/tracks, deduplicates stereo channels, and detects fps in Pro Tools .txt", () => {
    const pt = `SESSION NAME:\tDemo
TIMECODE FORMAT:\t25 Frame
TRACK NAME:\tMX Stereo
STATE:
CHANNEL\tEVENT\tCLIP NAME\tSTART TIME\tEND TIME\tDURATION\tSTATE
1\t1\tLa_Belle_et_la_Bete.L.wav\t01:00:00:00\t01:00:10:00\t00:00:10:00\tUnmuted
2\t1\tLa_Belle_et_la_Bete.R.wav\t01:00:00:00\t01:00:10:00\t00:00:10:00\tUnmuted
1\t2\tCoupee.wav\t01:00:20:00\t01:00:30:00\t00:00:10:00\tMuted

TRACK NAME:\tMX Inactive
STATE:\tInactive Muted
CHANNEL\tEVENT\tCLIP NAME\tSTART TIME\tEND TIME\tDURATION\tSTATE
1\t1\tOld.wav\t01:00:00:00\t01:00:10:00\t00:00:10:00\tUnmuted
`;
    const res = extractCueSheet(pt, { filename: "demo.txt" });
    expect(res.document.cues).toHaveLength(1);
    expect(res.document.cues[0]).toMatchObject({ cueTitle: "La Belle et la Bete", usageType: "background_instrumental", durationSeconds: 10 });
  });

  it("parses real Premiere XMEML with nested <file><media><audio> blocks and enforces FCPXML roles", () => {
    const xmeml = `<?xml version="1.0"?>
<xmeml version="4">
  <sequence>
    <name>Ep02</name>
    <media>
      <video>
        <track>
          <clipitem><name>CAM.mov</name><file id="f1"><media><audio><channelcount>2</channelcount></audio></media></file></clipitem>
        </track>
      </video>
      <audio>
        <track>
          <name>Musique</name>
          <clipitem>
            <name>Chanson.wav</name><start>0</start><end>480</end><rate><timebase>24</timebase></rate>
            <file id="f2"><media><audio><channelcount>2</channelcount></audio></media></file>
          </clipitem>
        </track>
        <track>
          <name>Musique</name>
          <clipitem>
            <name>Chanson.wav</name><start>0</start><end>480</end><rate><timebase>24</timebase></rate>
            <file id="f2"><media><audio><channelcount>2</channelcount></audio></media></file>
          </clipitem>
        </track>
        <track>
          <name>Dialogue</name>
          <clipitem><name>Voix.wav</name><start>0</start><end>240</end><rate><timebase>24</timebase></rate></clipitem>
        </track>
      </audio>
    </media>
  </sequence>
</xmeml>`;
    const res = extractCueSheet(xmeml, { filename: "ep02.xml", trackFilter: /musique/i });
    expect(res.format).toBe("fcpxml");
    expect(res.document.cues).toHaveLength(1);
    expect(res.document.cues[0]).toMatchObject({ cueTitle: "Chanson", durationSeconds: 20, trackName: "Musique" });

    const fcpxml = `<fcpxml><project name="P"><sequence><spine>
      <asset-clip name="NoRoleVideo.mov" offset="0s" duration="100/24s"/>
      <asset-clip name="Zero.wav" audioRole="music" offset="0s" duration="0/24s"/>
      <asset-clip name="Talk.wav" audioRole="dialogue" offset="0s" duration="240/24s"/>
    </spine></sequence></project></fcpxml>`;
    expect(extractCueSheet(fcpxml, { filename: "a.fcpxml" }).document.cues).toHaveLength(0);
    expect(extractCueSheet(fcpxml, { filename: "a.fcpxml", trackFilter: /dialogue/i }).document.cues).toHaveLength(1);
  });

  it("handles unquoted double quotes in cue CSV and respects trackFilter on empty tracks", () => {
    const csv = `Name,Duration,Track\nSong 12" Remix,01:00,A1\nSecond Song,00:30,\n`;
    const all = extractCueSheet(csv, { filename: "cues.csv" });
    expect(all.document.cues).toHaveLength(2);
    const filtered = extractCueSheet(csv, { filename: "cues.csv", trackFilter: /A1/ });
    expect(filtered.document.cues).toHaveLength(1);
  });

  it("resets TrackFilter budget per file and avoids filename collisions in cue watch", () => {
    const filter = createTrackFilter("MX");
    expect(filter.test("MX 1")).toBe(true);
    filter.reset?.();
    expect(filter.test("MX 2")).toBe(true);

    const watchDir = join(root, "cue-collision");
    const outDir = join(root, "cue-collision-out");
    mkdirSync(join(watchDir, "Ep01"), { recursive: true });
    const edl = `TITLE: A\n001  AX  AA  C  00:00:00:00 00:00:10:00 01:00:00:00 01:00:10:00\n* FROM CLIP NAME: Song.wav\n`;
    writeFileSync(join(watchDir, "Ep01", "Mix.edl"), edl);
    writeFileSync(join(watchDir, "Ep01 - Mix.edl"), edl);
    const outcomes = scanCueFolder({ directory: watchDir, outDirectory: outDir });
    expect(outcomes).toHaveLength(2);
    const writtenPaths = outcomes.map((o) => (o.status === "written" ? o.writtenTo : ""));
    expect(new Set(writtenPaths).size).toBe(2);
    expect(writtenPaths.every((p) => existsSync(p))).toBe(true);
  });

  it("supports Premiere nested named tracks and reversed nested playback", () => {
    const ticks = (s: number) => Math.round(s * 254_016_000_000);
    const xml = `<?xml version="1.0"?><PremiereData Version="3">
      <Media ObjectUID="m1"><FilePath>/x/Song.wav</FilePath></Media>
      <AudioMediaSource ObjectID="1"><MediaSource><Media ObjectURef="m1"/></MediaSource></AudioMediaSource>
      <AudioClip ObjectID="2"><Clip><Source ObjectRef="1"/></Clip></AudioClip>
      <SubClip ObjectID="3"><Clip ObjectRef="2"/></SubClip>
      <AudioClipTrackItem ObjectID="4"><ClipTrackItem><TrackItem><Start>${ticks(20)}</Start><End>${ticks(30)}</End></TrackItem><SubClip ObjectRef="3"/></ClipTrackItem></AudioClipTrackItem>
      <AudioClipTrack ObjectID="5"><ClipTrack><Track><Name>Musique</Name><Index>0</Index><IsMuted>false</IsMuted></Track><TrackItem ObjectRef="4"/></ClipTrack></AudioClipTrack>
      <AudioTrackGroup ObjectID="6"><Track ObjectURef="5"/></AudioTrackGroup>
      <Sequence ObjectUID="seq-inner"><TrackGroup><Second ObjectRef="6"/></TrackGroup><Name>Inner</Name></Sequence>
      <AudioSequenceSource ObjectID="7"><SequenceSource><Sequence ObjectURef="seq-inner"/></SequenceSource></AudioSequenceSource>
      <AudioClip ObjectID="8"><Clip><Source ObjectRef="7"/><InPoint>0</InPoint><OutPoint>${ticks(30)}</OutPoint><PlaybackSpeed>-1</PlaybackSpeed></Clip></AudioClip>
      <SubClip ObjectID="9"><Clip ObjectRef="8"/></SubClip>
      <AudioClipTrackItem ObjectID="10"><ClipTrackItem><TrackItem><Start>0</Start><End>${ticks(10)}</End></TrackItem><SubClip ObjectRef="9"/></ClipTrackItem></AudioClipTrackItem>
      <AudioClipTrack ObjectID="11"><ClipTrack><Track><Index>0</Index><IsMuted>false</IsMuted></Track><TrackItem ObjectRef="10"/></ClipTrack></AudioClipTrack>
      <AudioTrackGroup ObjectID="12"><Track ObjectURef="11"/></AudioTrackGroup>
      <Sequence ObjectUID="seq-main"><TrackGroup><Second ObjectRef="12"/></TrackGroup><Name>Main</Name></Sequence>
    </PremiereData>`;
    const parsed = parsePremiereProject(gzipSync(xml), { trackFilter: /musique/i });
    expect(parsed.sequence).toBe("Main");
    expect(parsed.cues).toHaveLength(1);
    expect(parsed.cues[0]).toMatchObject({ rawClipName: "Song.wav", durationSeconds: 10 });
  });

  it("decodes ID3v2.4 unsync before DLI and UTF-16BE MP4 data atoms", () => {
    const frameBody = Buffer.from([0x00, 0x00, 0xff, 0x00, 0x05, 0x03, ...Buffer.from("Aube")]);
    const sync = (n: number) => Buffer.from([(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127]);
    const frame = Buffer.concat([Buffer.from("TIT2"), sync(frameBody.length), Buffer.from([0x00, 0x03]), frameBody]);
    const tag = Buffer.concat([Buffer.from("ID3"), Buffer.from([4, 0, 0]), sync(frame.length), frame]);
    expect(parseId3(tag).title).toBe("Aube");

    const atom = (type: string, body: Buffer) => {
      const size = Buffer.alloc(4);
      size.writeUInt32BE(8 + body.length);
      return Buffer.concat([size, Buffer.from(type, "latin1"), body]);
    };
    const utf16be = Buffer.from([0x00, 0x48, 0x00, 0x69]); // "Hi"
    const dataPayload = Buffer.concat([Buffer.from([0, 0, 0, 2, 0, 0, 0, 0]), utf16be]);
    const m4a = Buffer.concat([
      atom("ftyp", Buffer.from("M4A \0\0\0\0")),
      atom("moov", atom("udta", atom("meta", Buffer.concat([Buffer.alloc(4), atom("ilst", atom("©nam", atom("data", dataPayload)))])))),
    ]);
    const m4aPath = join(root, "utf16.m4a");
    writeFileSync(m4aPath, m4a);
    expect(readMusicTags(m4aPath).title).toBe("Hi");
  });
});

describe("society & MCP regressions", () => {
  it("rejects truncated CSV lines, handles quoted multiline headers, clock-skewed NAS mtimes, and persists state", async () => {
    expect(() => parseDelimited("No;Nom;Montant\n1;Alice\n")).toThrow(/fewer cells/);
    expect(parseDelimited('"No\nmembre",Montant\n0042,10\n')).toEqual({ headers: ["No\nmembre", "Montant"], rows: [["0042", "10"]] });

    const socDir = join(root, "soc-clock");
    const stateFile = join(root, "soc-clock-state.json");
    mkdirSync(socDir, { recursive: true });
    const file = join(socDir, "dist.csv");
    writeFileSync(file, "No;Montant\n0042;10\n");
    const future = new Date(Date.now() + 60_000);
    utimesSync(file, future, future);
    const api = {
      apiKey: "palindrom_society_test",
      apiUrl: "https://app.test.invalid",
      fetchImpl: (async () => Response.json({ society: "x", members: [] })) as typeof fetch,
    };
    const first = await folderSender(api, socDir, "No", Date.now, { statePath: stateFile })();
    expect(first).toHaveLength(1);
    expect(existsSync(stateFile)).toBe(true);
    expect(existsSync(join(socDir, "society-watch-state.json"))).toBe(false);

    // Separate --once instance reuses persisted state and skips already-sent file.
    const second = await folderSender(api, socDir, "No", Date.now, { statePath: stateFile })();
    expect(second).toEqual([]);
  });

  it("fixes MCP initialize version fallback, notifications, validation, and elicitation preview", async () => {
    const init = (await handleJsonRpcMessage("producer", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} })) as {
      result: { protocolVersion: string };
    };
    expect(init.result.protocolVersion).toBe("2024-11-05");

    expect(await handleJsonRpcMessage("producer", { jsonrpc: "2.0", method: "$/cancelRequest" })).toBeNull();

    expect(await callMcpTool("producer", "palindrom_cue_extract", { filePath: "x.edl", fps: 0 })).toMatchObject({ isError: true });
    expect(await callMcpTool("producer", "palindrom_cue_extract", { filePath: "x.edl", airDate: "bad" })).toMatchObject({ isError: true });
    expect(await callMcpTool("venue", "palindrom_venue_parse_report", { filePath: "x.csv", today: "bad" })).toMatchObject({ isError: true });
    expect(
      await callMcpTool("producer", "palindrom_cue_submit", { document: { productionTitle: "", cues: [] } }, { apiKey: "palindrom_producer_test" }),
    ).toMatchObject({ isError: true });

    const sent: Array<{ id?: unknown; method?: string; params?: { message: string } }> = [];
    const fetchImpl = vi.fn<typeof fetch>();
    const session = createMcpSession("venue", (m) => sent.push(m as (typeof sent)[number]), {
      apiKey: "palindrom_venue_test",
      apiUrl: "https://app.test.invalid",
      fetchImpl,
    });
    await session.receive(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: { elicitation: {} } } }));
    const pending = session.receive(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "palindrom_venue_submit",
          arguments: { concerts: [{ artist: "X", performedOn: "2026-01-02", isFree: true, amountBeforeTaxes: 5000 }] },
        },
      }),
    );
    await vi.waitFor(() => expect(sent.at(-1)?.method).toBe("elicitation/create"));
    expect(sent.at(-1)!.params!.message).toContain("$5000");
    session.close();
    await pending;
    expect(fetchImpl).not.toHaveBeenCalled();

    const csvOut = join(root, "mcp-out.csv");
    vi.stubEnv("PALINDROM_OUTPUT_DIR", root);
    try {
      await callMcpTool("producer", "palindrom_cue_export_csv", {
        document: { productionTitle: "Série", cues: [{ cueTitle: "Été", durationSeconds: 10 }] },
        outputPath: csvOut,
      });
      expect(readFileSync(csvOut, "utf8").startsWith("\ufeff")).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("second-pass edge-case regressions", () => {
  it("parses French 3+ decimal amounts, Ventes de billets hors taxes, and compact 8pm times", () => {
    const csv =
      "Date;Artiste;Ventes de billets hors taxes\n" +
      "2026-10-10 8pm;Klô Pelgag;869,7543\n" +
      "2026-10-11 8pm;Ariane Roy;1234,567\n";
    const res = parseBoxOfficeReportCsv(csv, { today: "2026-10-20" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.report.taxes).toBe("excluded");
    expect(res.report.concerts.map((c) => [c.startTime, c.amountBeforeTaxes])).toEqual([
      ["20:00", 869.75],
      ["20:00", 1234.57],
    ]);
    expect(parseTime("8pm")).toBe("20:00");
  });

  it("handles CMX 3600 EDL A3+ tracks (NONE + AUD 3 4), AUDIO CLIP NAME, and rejects unknown format", () => {
    const edl = `TITLE: TEST
001  AX  NONE  C  00:00:00:00 00:00:30:00 01:00:00:00 01:00:30:00
AUD  3  4
* AUDIO CLIP NAME: Track3Music.wav
002  AX  NONE  C  00:00:00:00 00:00:10:00 01:01:00:00 01:01:10:00
* FROM CLIP NAME: NoAudioTrack.wav
`;
    const res = extractCueSheet(edl, { filename: "test.edl" });
    expect(res.document.cues).toHaveLength(1);
    expect(res.document.cues[0]).toMatchObject({ cueTitle: "Track3Music", trackName: "A3/A4", durationSeconds: 30 });
    expect(() => extractCueSheet(edl, { format: "bogus" as never })).toThrow(/Invalid format/);
  });

  it("handles XMEML crossfaded clips (-1 start/end) and split-stereo .L/.R merging", () => {
    const xmeml = `<xmeml version="4"><sequence><name>S</name><media><audio>
      <track><name>MX</name>
        <clipitem><name>Theme.L.wav</name><start>-1</start><end>240</end><in>0</in><out>240</out><rate><timebase>24</timebase></rate></clipitem>
      </track>
      <track><name>MX</name>
        <clipitem><name>Theme.R.wav</name><start>-1</start><end>240</end><in>0</in><out>240</out><rate><timebase>24</timebase></rate></clipitem>
      </track>
    </audio></media></sequence></xmeml>`;
    const res = extractCueSheet(xmeml, { filename: "s.xml" });
    expect(res.document.cues).toHaveLength(1);
    expect(res.document.cues[0]).toMatchObject({ cueTitle: "Theme", durationSeconds: 10 });
  });

  it("deduplicates Pro Tools .txt stereo channels even when EVENT numbers differ, and preserves leading tab in 2-col TSV", () => {
    const pt = `SESSION NAME:\tS
TRACK NAME:\tMX St
CHANNEL\tEVENT\tCLIP NAME\tSTART TIME\tEND TIME\tDURATION\tSTATE
1\t2\tSong.L.wav\t01:00:00:00\t01:00:15:00\t00:00:15:00\tUnmuted
2\t1\tSong.R.wav\t01:00:00:00\t01:00:15:00\t00:00:15:00\tUnmuted
`;
    expect(extractCueSheet(pt, { filename: "s.txt" }).document.cues).toHaveLength(1);
    expect(parseDelimited("\tNo membre\nval\t0042\n")).toEqual({ headers: ["", "No membre"], rows: [["val", "0042"]] });
  });

  it("rejects invalid format in MCP palindrom_cue_extract", async () => {
    expect(await callMcpTool("producer", "palindrom_cue_extract", { filePath: "x.edl", format: "premiere" })).toMatchObject({ isError: true });
  });

  it("expands French ligatures (œ/æ) for SOCAN CSV round-trips and venue artist deduplication", () => {
    const exportedCsv = `Production,Titre de l'œuvre,ISWC,Compositeur / Auteur,Code utilisation,Durée\nTest,Cœur d'hiver,T-123.456.789-0,Zoé,BI,01:00\n`;
    const reimported = extractCueSheet(exportedCsv, { filename: "socan.csv" });
    expect(reimported.document.cues).toHaveLength(1);
    expect(reimported.document.cues[0]).toMatchObject({ cueTitle: "Cœur d'hiver", durationSeconds: 60 });

    const venueCsv = "Date,Artiste,Recettes hors taxes\n2026-10-10,Cœur de pirate,600\n2026-10-10,Coeur de pirate,400\n";
    const parsed = parseBoxOfficeReportCsv(venueCsv, { today: "2026-10-20" });
    expect(parsed.ok && parsed.report.concerts).toHaveLength(1);
    expect(parsed.ok && parsed.report.concerts[0]!.amountBeforeTaxes).toBe(1000);
  });

  it("auto-detects 4-digit/NONE EDL without .edl extension and ignores Excel _x/*x spacing chars in numFmt", () => {
    const edl = `TITLE: FOUR\n0001  AX  NONE  C  00:00:00:00 00:00:10:00 01:00:00:00 01:00:10:00\nAUD  3\n* FROM CLIP NAME: Music.wav\n`;
    expect(extractCueSheet(edl).format).toBe("edl");

    const xlsx = buildMinimalXlsx({
      "xl/styles.xml": `<?xml version="1.0"?><styleSheet>
        <numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00_d"/></numFmts>
        <cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs>
      </styleSheet>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData>
        <row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Artiste</t></is></c><c r="C1" t="inlineStr"><is><t>Recettes hors taxes</t></is></c></row>
        <row r="2"><c r="A2" t="inlineStr"><is><t>2026-10-10</t></is></c><c r="B2" t="inlineStr"><is><t>A</t></is></c><c r="C2" t="n" s="1"><v>2500</v></c></row>
      </sheetData></worksheet>`,
    });
    const path = join(root, "spacing-fmt.xlsx");
    writeFileSync(path, xlsx);
    const res = parseBoxOfficeReportFile(path, { today: "2026-10-20" });
    expect(res.ok && res.report.concerts[0]!.amountBeforeTaxes).toBe(2500);
  });

  it("hardens readInputFile against non-regular files, normalizeCueUsageType against Object.prototype, and MCP against arbitrary file extensions", async () => {
    expect(() => readInputFile(root)).toThrow(/regular file/);
    if (existsSync("/dev/zero")) {
      expect(() => readInputFile("/dev/zero")).toThrow(/regular file/);
    }
    expect(normalizeCueUsageType("constructor")).toBe("other");
    expect(normalizeCueUsageType("toString")).toBe("other");

    expect(await callMcpTool("producer", "palindrom_cue_extract", { filePath: "/Users/test/.ssh/id_rsa" })).toMatchObject({ isError: true });
    expect(await callMcpTool("producer", "palindrom_cue_extract", { filePath: "/Users/test/.config/palindrom/config.json" })).toMatchObject({ isError: true });
    expect(await callMcpTool("venue", "palindrom_venue_parse_report", { filePath: "/Users/test/.env" })).toMatchObject({ isError: true });

    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { dependencies?: Record<string, string> };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
  });

  it("keeps real songs starting with Fade/Silence/Tone while still skipping technical markers, and surfaces venue Tariff 4.A notices", () => {
    expect(isIgnorableClip("Fade Into You.wav")).toBe(false);
    expect(isIgnorableClip("Fade to Black.wav")).toBe(false);
    expect(isIgnorableClip("Silence on tourne.wav")).toBe(false);
    expect(isIgnorableClip("Silence.wav")).toBe(false);
    expect(isIgnorableClip("(fade in)")).toBe(true);
    expect(isIgnorableClip("Silence")).toBe(true);
    expect(isIgnorableClip("1kHz_Tone.wav")).toBe(true);
    expect(isIgnorableClip("Room Tone.wav")).toBe(true);

    const freeReport = parseBoxOfficeReportCsv("Date,Artiste,Recettes hors taxes\n2026-10-10,Concert Gratuit,0\n", { today: "2026-10-20" });
    expect(freeReport.ok).toBe(true);
    if (!freeReport.ok) return;
    expect(freeReport.report.notices.some((n) => /performer fees/i.test(n))).toBe(true);
    expect(freeReport.report.notices.some((n) => /recorded music/i.test(n))).toBe(true);
    expect(freeReport.report.notices.some((n) => /Tariff 4\.B/i.test(n))).toBe(true);
  });
});

describe("third-pass audit regressions", () => {
  it("rejects non-boolean MCP flags, supports sports & bar in MCP venue, and rejects JSON-RPC arrays", async () => {
    const csvPath = join(root, "mcp-strict.csv");
    writeFileSync(csvPath, "Date,Artiste,Recettes\n2026-10-10,Ariane Roy,1149.75\n");
    expect(
      await callMcpTool("venue", "palindrom_venue_parse_report", { filePath: csvPath, today: "2026-10-20", taxesIncluded: "false" }),
    ).toMatchObject({ isError: true });
    expect(
      await callMcpTool("venue", "palindrom_venue_parse_report", { filePath: csvPath, today: "2026-10-20", associationMember: "false" }),
    ).toMatchObject({ isError: true });

    const sports = await callMcpTool("venue", "palindrom_venue_parse_report", {
      filePath: csvPath,
      today: "2026-10-20",
      event: "sports",
      taxesIncluded: true,
    });
    expect(sports.isError).toBeUndefined();
    expect(sports.data).toMatchObject({ event: "sports", estimates: { socanTariff9Total: 8, resoundTotal: 0.48 } });
    expect(
      await callMcpTool("venue", "palindrom_venue_parse_report", {
        filePath: csvPath,
        today: "2026-10-20",
        event: "sports",
        associationMember: true,
      }),
    ).toMatchObject({ isError: true });

    const bar = await callMcpTool("venue", "palindrom_venue_bar", {
      openDays: 3,
      months: 12,
      danceCapacity: 200,
      today: "2026-12-30",
      lang: "fr",
    });
    expect(bar.isError).toBeUndefined();
    expect(bar.data).toMatchObject({ venue: "bar", estimates: { combinedTotalBeforeTaxes: 1552.91 } });
    expect(await callMcpTool("venue", "palindrom_venue_bar", { openDays: "3" })).toMatchObject({ isError: true });

    expect(await callMcpTool("producer", "palindrom_cue_extract", { filePath: "x.edl", airDate: 20261010 })).toMatchObject({ isError: true });
    expect(
      await callMcpTool("producer", "palindrom_cue_export_csv", {
        document: { productionTitle: "Série", cues: [{ cueTitle: "Été", durationSeconds: 10 }] },
        lang: "es",
      }),
    ).toMatchObject({ isError: true });
    expect(await handleJsonRpcMessage("producer", [])).toMatchObject({ error: { code: -32600 } });
  });

  it("handles leading-zero French decimals, date fallbacks, XLSX currency formats, relative targets, and symmetric I/O errors", async () => {
    const csv =
      "Date;Heure;Artiste;Recettes hors taxes\n" +
      "05/05/2026;;A;0,500\n" +
      "05/05/2026 20:00;;B;1,000\n";
    const parsed = parseBoxOfficeReportCsv(csv, { today: "2026-10-20" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.concerts.map((c) => [c.artist, c.performedOn, c.startTime, c.amountBeforeTaxes])).toEqual([
      ["A", "2026-05-05", "", 0.5],
      ["B", "2026-05-05", "20:00", 1000],
    ]);
    expect(readNumber("0,500")).toBeNull();
    expect(readNumber("1,000")).toBe(1000);

    const mixedInvalidDate = "Date,Artiste,Recettes hors taxes\n04/15/2026,Valid,100\n25/30/2026,Bad,50\n";
    const r2 = parseBoxOfficeReportCsv(mixedInvalidDate, { today: "2026-10-20" });
    expect(r2.ok && r2.report.concerts).toHaveLength(1);

    const neg = parseBoxOfficeReportCsv("Date,Artiste,Recettes hors taxes\n2026-05-05,A,100\n2026-05-06,B,-50\n", { today: "2026-10-20" });
    expect(neg.ok).toBe(false);
    if (!neg.ok) expect(neg.error).toMatch(/negative net receipts/i);

    const missingXlsx = join(root, "does-not-exist.xlsx");
    expect(() => parseBoxOfficeReportFile(missingXlsx, { today: "2026-10-20" })).toThrow();
    expect(await processVenueReportFile(missingXlsx, { today: "2026-10-20" })).toMatchObject({ status: "error", retry: true });

    const xlsx = buildMinimalXlsx({
      "xl/workbook.xml": `<?xml version="1.0"?><workbook><sheets><sheet name="Hidden" sheetId="1" state="hidden" r:id="rId1"/><sheet name="Data" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="../xl/worksheets/sheet2.xml"/></Relationships>`,
      "xl/styles.xml": `<?xml version="1.0"?><styleSheet>
        <numFmts count="2">
          <numFmt numFmtId="164" formatCode="#,##0.00\\ CAD"/>
          <numFmt numFmtId="165" formatCode="0.00 USD"/>
        </numFmts>
        <cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs>
      </styleSheet>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Wrong</t></is></c></row></sheetData></worksheet>`,
      "xl/worksheets/sheet2.xml": `<?xml version="1.0"?><worksheet><sheetData>
        <row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Artiste</t></is></c><c r="C1" t="inlineStr"><is><t>Recettes hors taxes</t></is></c></row>
        <row r="2"><c r="A2" t="inlineStr"><is><t>2026-10-10</t></is></c><c r="B2" t="inlineStr"><is><t>A</t></is></c><c r="C2" t="n" s="1"><v>1500</v></c></row>
        <row r="3"><c r="A3" t="inlineStr"><is><t>2026-10-11</t></is></c><c r="B3" t="inlineStr"><is><t>B</t></is></c><c r="C3" t="n" s="2"><v>250</v></c></row>
      </sheetData></worksheet>`,
    });
    const xPath = join(root, "rel-currency.xlsx");
    writeFileSync(xPath, xlsx);
    const rx = parseBoxOfficeReportFile(xPath, { today: "2026-10-20" });
    expect(rx.ok).toBe(true);
    if (!rx.ok) return;
    expect(rx.report.concerts.map((c) => c.amountBeforeTaxes)).toEqual([1500, 250]);

    const typed = ["3", "12", "0", "5", "2", "0", "0"];
    const barAnswers = await askBarAnswers("fr", async () => typed.shift()!);
    expect(barAnswers.karaokeDays).toBe(2);
    expect(typed).toEqual([]);
  });

  it("handles Reaper CSV M:SS.mmm, CR-only CSV, XML entity decoding, out-of-order PT stereo, schema truncation, MP4 size=0, and cue watch media ignore", () => {
    expect(parseCueDurationSeconds("0:15.500")).toBe(16);
    const reaperCsv = "#,Name,Start,End,Length\rR1,Intro,0:00.000,0:15.500,0:15.500\rR2,Outro,1:00.000,1:30.400,\r";
    const reaper = extractCueSheet(reaperCsv, { filename: "regions.csv" });
    expect(reaper.document.cues.map((c) => [c.cueTitle, c.durationSeconds])).toEqual([
      ["Intro", 16],
      ["Outro", 30],
    ]);

    const fcpxml = `<fcpxml><project name="L&#x2019;&#39;hiver &amp;lt;test&amp;gt;"><sequence><spine>
      <asset-clip name="A&amp;lt;B&#39;s.wav" audioRole="${"music_".repeat(30)}" offset="0s" duration="240/24s"/>
    </spine></sequence></project></fcpxml>`;
    const xmlRes = extractCueSheet(fcpxml, { filename: "entities.fcpxml" });
    expect(xmlRes.document.productionTitle).toBe("L’'hiver &lt;test&gt;");
    expect(xmlRes.document.cues[0]!.rawClipName).toBe("A&lt;B's.wav");
    expect(cueSheetDocumentSchema.safeParse(xmlRes.document).success).toBe(true);

    const ptReversed = `SESSION NAME:\tS\nTRACK NAME:\tMX St\nCHANNEL\tEVENT\tCLIP NAME\tSTART TIME\tEND TIME\tDURATION\tSTATE\n2\t1\tSong.R.wav\t01:00:00:00\t01:00:15:00\t00:00:15:00\tUnmuted\n1\t1\tSong.L.wav\t01:00:00:00\t01:00:15:00\t00:00:15:00\tUnmuted\n`;
    expect(extractCueSheet(ptReversed, { filename: "rev.txt" }).document.cues).toHaveLength(1);

    // MP4 atom with size=0 (extends to end of parent)
    const atom = (type: string, body: Buffer, zeroSize = false) => {
      const size = Buffer.alloc(4);
      size.writeUInt32BE(zeroSize ? 0 : 8 + body.length);
      return Buffer.concat([size, Buffer.from(type, "latin1"), body]);
    };
    const dataPayload = Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from("Zéro")]);
    const m4a = Buffer.concat([
      atom("ftyp", Buffer.from("M4A \0\0\0\0")),
      atom("moov", atom("udta", atom("meta", Buffer.concat([Buffer.alloc(4), atom("ilst", atom("©nam", atom("data", dataPayload, true), true), true)]), true), true)),
    ]);
    const m4aPath = join(root, "zero-size.m4a");
    writeFileSync(m4aPath, m4a);
    expect(readMusicTags(m4aPath).title).toBe("Zéro");

    // Media matching: Theme.L.wav-01 -> Theme.wav, and ignoring Audio Previews in cue watch
    const mediaDir = join(root, "media-match");
    const previewDir = join(mediaDir, "Adobe Premiere Pro Audio Previews");
    const watchOut = join(root, "media-watch-out");
    mkdirSync(previewDir, { recursive: true });
    const wavWithTitle = (title: string) => {
      const chunk = (id: string, body: Buffer) => {
        const s = Buffer.alloc(4);
        s.writeUInt32LE(body.length);
        return Buffer.concat([Buffer.from(id), s, body, Buffer.alloc(body.length % 2)]);
      };
      return Buffer.concat([Buffer.from("RIFF\0\0\0\0WAVE"), chunk("LIST", Buffer.concat([Buffer.from("INFO"), chunk("INAM", Buffer.from(`${title}\0`))]))]);
    };
    writeFileSync(join(mediaDir, "Theme.wav"), wavWithTitle("Real Theme"));
    writeFileSync(join(previewDir, "Theme.wav"), wavWithTitle("Conflicting Preview"));
    const doc = cueSheetDocumentSchema.parse({ productionTitle: "T", cues: [{ cueTitle: "Theme", rawClipName: "Theme.L.wav-01", durationSeconds: 10 }] });
    expect(addMediaTags(doc, { folder: mediaDir }).document.cues[0]!.cueTitle).toBe("Theme"); // conflicted without ignoreDirs
    writeFileSync(
      join(mediaDir, "Ep01.edl"),
      `TITLE: EP01\n001  AX  AA  C  00:00:00:00 00:00:10:00 01:00:00:00 01:00:10:00\n* FROM CLIP NAME: Theme.L.wav-01\n`,
    );
    const watchOutcomes = scanCueFolder({ directory: mediaDir, outDirectory: watchOut });
    expect(watchOutcomes).toHaveLength(1);
    expect(watchOutcomes[0]).toMatchObject({ status: "written", media: { filesFound: 1, ambiguous: 0 } });
    expect(readFileSync(join(watchOut, "Ep01.edl.json"), "utf8")).toContain("Real Theme");
  });

  it("fixes parseArgs empty string, validates CLI flags & JSON errors, and outputs valid JSON for society watch --once --json", async () => {
    expect(parseArgs(["cue", "extract", "--title", "", "file.edl"])).toEqual({
      positionals: ["cue", "extract", "file.edl"],
      flags: { title: "" },
    });

    const runCliProc = (...args: string[]) =>
      spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], { encoding: "utf8" });

    const missingCsv = runCliProc("venue", "parse", join(root, "nope.csv"), "--json");
    expect(missingCsv.status).toBe(2);
    expect(JSON.parse(missingCsv.stdout)).toMatchObject({ ok: false });

    const badFlag = runCliProc("venue", "parse", join(root, "nope.csv"), "--tax-included", "--json");
    expect(badFlag.status).toBe(1);
    expect(JSON.parse(badFlag.stdout)).toMatchObject({ ok: false, error: expect.stringMatching(/Unknown option --tax-included/) });

    const missingTrack = runCliProc("cue", "extract", join(root, "nope.edl"), "--track", "--json");
    expect(missingTrack.status).toBe(1);
    expect(JSON.parse(missingTrack.stdout)).toMatchObject({ ok: false, error: expect.stringMatching(/Missing value for --track/) });

    const socDir = join(root, "soc-json-once");
    mkdirSync(socDir, { recursive: true });
    const written: string[] = [];
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ society: "s", members: [] }));
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => written.push(String(chunk)) > 0);
    try {
      await runSociety("watch", socDir, { "member-column": "No", once: true, json: true, key: "palindrom_society_test", "api-url": "https://app.test.invalid" });
      expect(JSON.parse(written.join(""))).toEqual({ directory: socDir, outcomes: [] });
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("fourth-pass audit regressions", () => {
  it("handles XMEML trailing track <enabled>FALSE</enabled>, bypassed clip <filter>, and FCPXML enabled='0'", () => {
    const xmeml = `<xmeml version="4"><sequence><name>Ep</name><media><audio>
      <track>
        <name>MutedTrack</name>
        <clipitem><name>SkipTrack.wav</name><enabled>TRUE</enabled><start>0</start><end>240</end><rate><timebase>24</timebase></rate></clipitem>
        <enabled>FALSE</enabled>
      </track>
      <track>
        <name>ActiveTrack</name>
        <clipitem>
          <name>KeptWithBypassedFx.wav</name>
          <enabled>TRUE</enabled>
          <start>0</start><end>240</end><rate><timebase>24</timebase></rate>
          <filter><effect><name>EQ</name></effect><enabled>FALSE</enabled></filter>
        </clipitem>
        <clipitem>
          <name>DisabledClip.wav</name>
          <start>240</start><end>480</end><rate><timebase>24</timebase></rate>
          <filter><effect><name>Levels</name></effect><enabled>TRUE</enabled></filter>
          <enabled>FALSE</enabled>
        </clipitem>
        <enabled>TRUE</enabled>
      </track>
    </audio></media></sequence></xmeml>`;
    const xRes = extractCueSheet(xmeml, { filename: "ep.xml" });
    expect(xRes.document.cues.map((c) => c.cueTitle)).toEqual(["KeptWithBypassedFx"]);

    const fcpxml = `<fcpxml><project name="P"><sequence><spine>
      <asset-clip name="Muted.wav" audioRole="music" enabled="0" offset="0s" duration="240/24s"/>
      <audio name="MutedAudio.wav" role="music" enabled="0" offset="0s" duration="240/24s"/>
      <asset-clip name="ShortStinger.wav" audioRole="music" offset="0s" duration="0.4s"/>
    </spine></sequence></project></fcpxml>`;
    const fRes = extractCueSheet(fcpxml, { filename: "p.fcpxml" });
    expect(fRes.document.cues.map((c) => [c.cueTitle, c.durationSeconds])).toEqual([["ShortStinger", 1]]);
    expect(parseCueDurationSeconds("0.4s")).toBe(1);
    expect(parseCueDurationSeconds("0s")).toBe(0);
  });

  it("keeps Premiere nested sequences nested even when placed on a muted track", () => {
    const ticks = (s: number) => Math.round(s * 254_016_000_000);
    const xml = `<?xml version="1.0"?><PremiereData Version="3">
      <Media ObjectUID="m1"><FilePath>/x/NestedSong.wav</FilePath></Media>
      <AudioMediaSource ObjectID="1"><MediaSource><Media ObjectURef="m1"/></MediaSource></AudioMediaSource>
      <AudioClip ObjectID="2"><Clip><Source ObjectRef="1"/></Clip></AudioClip>
      <SubClip ObjectID="3"><Clip ObjectRef="2"/></SubClip>
      <AudioClipTrackItem ObjectID="4"><ClipTrackItem><TrackItem><Start>0</Start><End>${ticks(10)}</End></TrackItem><SubClip ObjectRef="3"/></ClipTrackItem></AudioClipTrackItem>
      <AudioClipTrack ObjectID="5"><ClipTrack><Track><Index>0</Index><IsMuted>false</IsMuted></Track><TrackItem ObjectRef="4"/></ClipTrack></AudioClipTrack>
      <AudioTrackGroup ObjectID="6"><Track ObjectURef="5"/></AudioTrackGroup>
      <Sequence ObjectUID="seq-sub"><TrackGroup><Second ObjectRef="6"/></TrackGroup><Name>SubMusic</Name></Sequence>
      <AudioSequenceSource ObjectID="7"><SequenceSource><Sequence ObjectURef="seq-sub"/></SequenceSource></AudioSequenceSource>
      <AudioClip ObjectID="8"><Clip><Source ObjectRef="7"/></Clip></AudioClip>
      <SubClip ObjectID="9"><Clip ObjectRef="8"/></SubClip>
      <AudioClipTrackItem ObjectID="10"><ClipTrackItem><TrackItem><Start>0</Start><End>${ticks(10)}</End></TrackItem><SubClip ObjectRef="9"/></ClipTrackItem></AudioClipTrackItem>
      <AudioClipTrack ObjectID="11"><ClipTrack><Track><Index>0</Index><IsMuted>true</IsMuted></Track><TrackItem ObjectRef="10"/></ClipTrack></AudioClipTrack>
      <AudioTrackGroup ObjectID="12"><Track ObjectURef="11"/></AudioTrackGroup>
      <Sequence ObjectUID="seq-main"><TrackGroup><Second ObjectRef="12"/></TrackGroup><Name>Episode01</Name></Sequence>
    </PremiereData>`;
    const parsed = parsePremiereProject(gzipSync(xml));
    expect(parsed.sequence).toBe("Episode01");
    expect(parsed.cues).toEqual([]);
  });

  it("allows nullable promoter/amount in MCP venue submit schema, batches >200 concerts, and returns JSON from cue export --json", async () => {
    const venueSubmitTool = listToolsForProfile("venue").find((t) => t.name === "palindrom_venue_submit")!;
    const itemProps = (venueSubmitTool.inputSchema.properties as { concerts: { items: { properties: Record<string, { type: unknown }> } } }).concerts.items.properties;
    expect(itemProps.promoter!.type).toEqual(["string", "null"]);
    expect(itemProps.amountBeforeTaxes!.type).toEqual(["number", "null"]);

    const concerts = Array.from({ length: 205 }, (_, i) => ({
      artist: `Artiste ${i}`,
      performedOn: `2026-01-${String((i % 28) + 1).padStart(2, "0")}`,
      startTime: "20:00",
      amountBeforeTaxes: 100,
      isFree: false,
      promoter: null,
    }));
    expect(venueConcertsDocumentSchema.safeParse({ concerts }).success).toBe(true);

    const batches: number[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { concerts: unknown[] };
      batches.push(body.concerts.length);
      return Response.json({ ok: true, added: body.concerts.length, skippedExisting: 0, skippedUpcoming: 0 });
    };
    const res = await callMcpTool(
      "venue",
      "palindrom_venue_submit",
      { concerts },
      { apiKey: "palindrom_venue_test", apiUrl: "https://app.test.invalid", fetchImpl, confirm: async () => true },
    );
    expect(res.isError).toBeUndefined();
    expect(batches).toEqual([200, 5]);
    expect(res.data).toMatchObject({ added: 205 });

    const sheetPath = join(root, "export-json.json");
    writeFileSync(sheetPath, JSON.stringify({ productionTitle: "Série", cues: [{ cueTitle: "Thème", durationSeconds: 30 }] }));
    const exported = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "cue", "export", sheetPath, "--json"], { encoding: "utf8" });
    expect(exported.status).toBe(0);
    expect(JSON.parse(exported.stdout)).toMatchObject({ ok: true, cueCount: 1, csv: expect.stringContaining("Thème") });
  });
});
