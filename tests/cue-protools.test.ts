import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { extractCueFile } from "../src/cue/file.js";
import { extractCueSheet } from "../src/cue/parsers.js";
import { parseProToolsSession, ProToolsReadError } from "../src/cue/protools.js";
import { scanCueFolder } from "../src/cue/watch.js";

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures/protools", name));
const session = (name: string) => gunzipSync(fixture(`${name}.ptx.gz`));
const root = mkdtempSync(join(tmpdir(), "palindrom-protools-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const short = (name: string, track?: RegExp) =>
  parseProToolsSession(session(name), { trackFilter: track ?? null }).cues.map((cue) => [cue.trackName, cue.rawClipName, cue.timecodeIn, cue.timecodeOut]);

describe("Pro Tools session", () => {
  it("gives the same clips and times as the text export written by Pro Tools", () => {
    const exported = extractCueSheet(fixture("official.txt").toString("utf8"), { filename: "official.txt" }).document.cues;
    const line = (cue: (typeof exported)[number]) => [cue.trackName, cue.rawClipName!.replace(/\.wav$/, ""), cue.timecodeIn, cue.timecodeOut].join(" | ");
    const read = parseProToolsSession(session("official"));
    expect(exported).toHaveLength(14);
    expect(read.cues.map(line).sort()).toEqual(exported.map(line).sort());
    expect(read.media[0]).toEqual({
      relativePath: "Audio Files/A 1_01.wav",
      filePath: "/Volumes/Macintosh HD/Users/fantopop/Dropbox/Python/Pro Tools Session Info Reader/sample_session/Audio Files/A 1_01.wav",
    });
  });

  it("reads clip groups and loops, joins the channels, leaves muted clips", () => {
    expect(short("groups")).toEqual([
      ["Au_Drums_St", "drums_st.wav", "01:00:00:00", "01:00:04:00"],
      ["Au_Bass_M", "bass_m.wav", "01:00:00:00", "01:00:04:00"],
      ["Au_Gtr_St", "gtr_dl.L.wav", "01:00:00:00", "01:00:06:00"],
      ["Au_Vox_Lead_M", "vox_m.wav", "01:00:00:00", "01:00:06:00"],
      ["Au_Keys_St", "keys_st.wav", "01:00:00:00", "01:00:04:00"],
      ["Au_Perc_St", "perc_st.wav", "01:00:00:00", "01:00:02:00"],
      ["Au_Amb_M", "amb_m.wav", "01:00:00:00", "01:00:04:00"],
      ["Au_Keys_St", "perc_st.wav", "01:00:04:00", "01:00:06:00"],
      ["Au_Amb_M", "fx_m.wav", "01:00:04:00", "01:00:07:00"],
    ]);
    expect(parseProToolsSession(session("groups")).notes.join("\n")).toMatch(/No track is named as music[\s\S]*Looped clips/);
  });

  it("reads only the tracks named as music, and says which ones it left", () => {
    const { cues, notes } = parseProToolsSession(session("muted"));
    expect(cues.map((cue) => [cue.trackName, cue.timecodeIn])).toEqual([["MX 1", "01:00:00;00"], ["MX 1", "01:00:04;00"]]);
    expect(notes).toEqual([expect.stringContaining("Not read: Au_Gtr_St, Au_Vox_Lead_M, Au_FX_M, Au_Perc_St, Au_Amb_M.")]);
  });

  it("leaves muted and inactive tracks, even when they are asked for", () => {
    expect(short("muted", /Drums|Bass|Vox/).map(([track]) => track)).toEqual(["Au_Vox_Lead_M"]);
  });

  it("refuses what it cannot read, and says what to do", () => {
    const old = session("official");
    old[0x12] = 1;
    expect(() => parseProToolsSession(old)).toThrow(/older than Pro Tools 10.*Session Info as Text/);
    expect(() => parseProToolsSession(Buffer.from("SESSION NAME:\tx"))).toThrow(ProToolsReadError);
    const whole = session("groups");
    for (let size = 0; size < whole.length; size += 30_011) expect(() => parseProToolsSession(whole.subarray(0, size))).toThrow(ProToolsReadError);
  });

  it("is picked up in a watched folder, without its automatic backups", () => {
    const folder = join(root, "Ep01");
    mkdirSync(join(folder, "Session File Backups"), { recursive: true });
    writeFileSync(join(folder, "Ep01.ptx"), session("muted"));
    writeFileSync(join(folder, "Session File Backups", "Ep01.bak.001.ptx"), session("muted"));
    expect(extractCueFile(join(folder, "Ep01.ptx"))).toMatchObject({ format: "protools", document: { sourceFormat: "protools", productionTitle: "Ep01" } });
    const outcomes = scanCueFolder({ directory: folder, outDirectory: join(root, "out") });
    expect(outcomes).toMatchObject([{ file: "Ep01.ptx", status: "written", cueCount: 2, notes: [expect.stringContaining("MX 1")] }]);
  });
});
