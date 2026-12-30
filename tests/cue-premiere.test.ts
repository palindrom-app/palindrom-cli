import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { extractCueFile } from "../src/cue/file.js";
import { parsePremiereProject } from "../src/cue/premiere.js";
import { scanCueFolder } from "../src/cue/watch.js";
import { callMcpTool } from "../src/mcp/server.js";

const root = mkdtempSync(join(tmpdir(), "palindrom-premiere-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Clip = { file?: string; nested?: string; start: number; end: number; inPoint?: number; tag?: string; off?: boolean; video?: boolean; relative?: string };
type Track = { name?: string; muted?: boolean; clips: Clip[] };
const ticks = (seconds: number) => Math.round(seconds * 254_016_000_000);

/** Same objects and links as a project saved by Premiere Pro 2024. */
function project(sequences: Record<string, Track[]>, { zeroSeconds = 0 } = {}): Buffer {
  let id = 0;
  const out: string[] = [];
  const add = (tag: string, body: string, own = `${(id += 1)}`) => {
    out.push(`<${tag} ObjectID="${own}" ClassID="x" Version="1">${body}</${tag}>`);
    return own;
  };
  for (const [name, tracks] of Object.entries(sequences)) {
    const trackIds = tracks.map((track, index) => {
      const items = track.clips.map((clip) => {
        const source = clip.nested
          ? add("AudioSequenceSource", `<SequenceSource Version="1"><Sequence ObjectURef="seq-${clip.nested}"/></SequenceSource>`)
          : add(
              "AudioMediaSource",
              `<MediaSource Version="1"><Media ObjectURef="${add("Media", `${clip.video ? '<VideoStream ObjectRef="0"/>' : ""}${clip.relative ? `<RelativePath>${clip.relative}</RelativePath>` : ""}<FilePath>${clip.file}</FilePath>`)}"/></MediaSource>`,
            );
        const audioClip = add("AudioClip", `<Clip Version="18"><Source ObjectRef="${source}"/>${clip.inPoint ? `<InPoint>${ticks(clip.inPoint)}</InPoint>` : ""}</Clip>`);
        const subClip = add("SubClip", `<Clip ObjectRef="${audioClip}"/><Name>renamed</Name>`);
        return add(
          "AudioClipTrackItem",
          `<ClipTrackItem Version="8"><TrackItem Version="3">${clip.tag ? `<ESP.Tag>${clip.tag}</ESP.Tag>` : ""}${clip.start ? `<Start>${ticks(clip.start)}</Start>` : ""}<End>${ticks(clip.end)}</End></TrackItem><SubClip ObjectRef="${subClip}"/>${clip.off ? "<IsMuted>true</IsMuted>" : ""}</ClipTrackItem>`,
        );
      });
      return add(
        "AudioClipTrack",
        `<ClipTrack Version="2"><Track Version="3">${track.name ? `<Name>${track.name}</Name>` : ""}<Index>${index}</Index><IsMuted>${Boolean(track.muted)}</IsMuted></Track><ClipItems><TrackItems>${items.map((i, n) => `<TrackItem Index="${n}" ObjectRef="${i}"/>`).join("")}</TrackItems></ClipItems></ClipTrack>`,
      );
    });
    const group = add("AudioTrackGroup", `<Tracks>${trackIds.map((t, n) => `<Track Index="${n}" ObjectURef="${t}"/>`).join("")}</Tracks>`);
    out.push(`<Sequence ObjectUID="seq-${name}" ClassID="x"><MZ.ZeroPoint>${ticks(zeroSeconds)}</MZ.ZeroPoint><TrackGroup><Second ObjectRef="${group}"/></TrackGroup><Name>${name}</Name></Sequence>`);
  }
  return gzipSync(`<?xml version="1.0"?>\n<PremiereData Version="3">${out.join("\n")}</PremiereData>\n`);
}
const short = (content: Buffer, options = {}) =>
  parsePremiereProject(content, options).cues.map((c) => [c.rawClipName, c.timecodeIn, c.durationSeconds]);

describe("Premiere Pro project", () => {
  it("keeps the music, leaves camera sound, dialogue, muted tracks and clips turned off", () => {
    const content = project(
      {
        Ep01: [
          { clips: [{ file: "/x/CAM.mov", video: true, start: 0, end: 50 }, { file: "/x/Marie.wav", tag: "dialog", start: 0, end: 9 }] },
          { name: "Musique &amp; ambiances", clips: [{ file: "C:\\Projet\\L&apos;aube.wav", start: 5, end: 35 }, { file: "/x/Essai.wav", start: 40, end: 50, off: true }] },
          { muted: true, clips: [{ file: "/x/Ancienne.wav", start: 0, end: 50 }] },
          { clips: [{ file: "/x/Clip.mov", video: true, tag: "music", start: 60, end: 70 }] },
        ],
      },
      { zeroSeconds: 3600 },
    );
    const result = parsePremiereProject(content);
    expect(short(content)).toEqual([["L'aube.wav", "01:00:05.000", 30], ["Clip.mov", "01:01:00.000", 10]]);
    expect(result.cues[0]!.trackName).toBe("A2 Musique & ambiances");
    expect(result.skipped).toBe(4);
    expect(short(content, { trackFilter: /musique/i })).toHaveLength(1);
  });

  it("counts a song cut in pieces once, and a song that comes back twice", () => {
    const song = { file: "/x/Song.wav" };
    const content = project({ Ep01: [{ clips: [{ ...song, start: 0, end: 10 }, { ...song, start: 10, end: 20 }, { ...song, start: 100, end: 105 }] }, { clips: [{ ...song, start: 0, end: 20 }] }] });
    expect(short(content)).toEqual([["Song.wav", "00:00:00.000", 20], ["Song.wav", "00:01:40.000", 5]]);
  });

  it("reads nested sequences, only the part that is used", () => {
    const content = project({
      Musique: [{ clips: [{ file: "/x/A.wav", start: 0, end: 30 }, { file: "/x/B.wav", start: 30, end: 60 }] }],
      Ep01: [{ clips: [{ nested: "Musique", start: 100, end: 120, inPoint: 20 }] }],
    });
    expect(parsePremiereProject(content).sequence).toBe("Ep01");
    expect(short(content)).toEqual([["A.wav", "00:01:40.000", 10], ["B.wav", "00:01:50.000", 10]]);
  });

  it("never chooses between two edits, and survives a sequence nested in itself", () => {
    const track = [{ clips: [{ file: "/x/A.wav", start: 0, end: 30 }] }];
    const content = project({ "Ep01 v1": track, "Ep01 v2": track });
    expect(() => parsePremiereProject(content)).toThrow(/several sequences.*"Ep01 v1", "Ep01 v2"/);
    expect(parsePremiereProject(content, { sequence: "ep01 V2" }).cues).toHaveLength(1);
    expect(short(project({ Loop: [{ clips: [{ nested: "Loop", start: 0, end: 10 }] }] }))).toEqual([]);
  });

  it("refuses a file cut short or that is something else", () => {
    const content = project({ Ep01: [] });
    expect(() => parsePremiereProject(content.subarray(0, content.length - 20))).toThrow();
    expect(() => parsePremiereProject(Buffer.from("TITLE: x"))).toThrow(/Not a complete/);
  });
});

const info = (title: string) => {
  const chunk = (name: string, body: Buffer) => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(body.length);
    return Buffer.concat([Buffer.from(name), size, body, Buffer.alloc(body.length % 2)]);
  };
  return Buffer.concat([Buffer.from("RIFF\0\0\0\0WAVE"), chunk("LIST", Buffer.concat([Buffer.from("INFO"), chunk("INAM", Buffer.from(title))]))]);
};

describe("music files of a project", () => {
  it("finds them by the project's own path, without --media, also through MCP", async () => {
    mkdirSync(join(root, "p/son"), { recursive: true });
    writeFileSync(join(root, "p/son/MX_v3.wav"), info("Forêt"));
    const path = join(root, "p/Ep01.prproj");
    writeFileSync(path, project({ Montage: [{ clips: [{ file: "D:\\Ailleurs\\MX_v3.wav", relative: ".\\son\\MX_v3.wav", start: 0, end: 12 }] }] }));
    const result = extractCueFile(path);
    expect(result.document).toMatchObject({ productionTitle: "Ep01", sourceFormat: "premiere", territory: "CA" });
    expect(result.document.cues[0]).toMatchObject({ cueTitle: "Forêt", durationSeconds: 12 });
    expect(JSON.stringify(await callMcpTool("producer", "palindrom_cue_extract", { filePath: path }))).toContain("Forêt");
  });
});

describe("watched folder", () => {
  const watched = join(root, "w");
  const out = join(root, "out");
  const options = { directory: watched, outDirectory: out, broadcaster: "TVA" };
  const edit = (seconds: number, at: number) => {
    const path = join(watched, "Serie/Ep01.prproj");
    writeFileSync(path, project({ Montage: [{ clips: [{ file: "/x/Aube.wav", start: 0, end: seconds }] }] }));
    utimesSync(path, at, at);
  };

  it("prepares each new or changed edit once, and never writes among the editor's files", () => {
    mkdirSync(join(watched, "Serie/Adobe Premiere Pro Auto-Save"), { recursive: true });
    edit(10, 1000);
    writeFileSync(join(watched, "Serie/Adobe Premiere Pro Auto-Save/Ep01-1.prproj"), project({ X: [] }));
    writeFileSync(join(watched, "notes.txt"), "À faire");
    writeFileSync(join(watched, "casse.prproj"), "coupé");
    const before = readdirSync(watched, { recursive: true }).sort();
    const first = scanCueFolder(options);
    expect(first.map((o) => [o.file, o.status])).toEqual([["Serie/Ep01.prproj", "written"], ["casse.prproj", "error"]]);
    expect(readdirSync(watched, { recursive: true }).sort()).toEqual(before);
    expect(readFileSync(join(out, "Serie - Ep01.prproj.csv"), "utf8")).toMatch(/TVA.*Aube.*00:10/);
    expect(scanCueFolder(options).map((o) => o.status)).toEqual(["error"]);
    edit(20, 2000);
    expect(scanCueFolder(options)[0]).toMatchObject({ status: "written" });
    expect(readFileSync(join(out, "Serie - Ep01.prproj.csv"), "utf8")).toContain("00:20");
  });

  it("keeps a cue sheet that a person corrected", () => {
    const csv = join(out, "Serie - Ep01.prproj.csv");
    writeFileSync(csv, "corrigé");
    edit(30, 3000);
    expect(scanCueFolder(options)[0]).toMatchObject({ status: "kept" });
    edit(40, 4000);
    expect(scanCueFolder(options)[0]).toMatchObject({ status: "kept" });
    expect(readFileSync(csv, "utf8")).toBe("corrigé");
    expect(readFileSync(join(out, "Serie - Ep01.prproj.new.csv"), "utf8")).toContain("00:40");
    expect(existsSync(`${csv}.tmp`)).toBe(false);
    expect(() => scanCueFolder({ ...options, outDirectory: watched })).toThrow(/another folder/);
  });
});
