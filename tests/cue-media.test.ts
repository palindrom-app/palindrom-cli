import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { addMediaTags } from "../src/cue/media.js";
import { readMusicTags } from "../src/cue/tags.js";
import { cueSheetDocumentSchema } from "../src/types.js";

const root = mkdtempSync(join(tmpdir(), "palindrom-media-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const u32 = (n: number, big = false) => {
  const b = Buffer.alloc(4);
  if (big) b.writeUInt32BE(n);
  else b.writeUInt32LE(n);
  return b;
};
const sync = (n: number) => Buffer.from([(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127]);
const frame = (id: string, encoding: number, value: Buffer) =>
  Buffer.concat([Buffer.from(id), u32(value.length + 1, true), Buffer.from([0, 0, encoding]), value]);
const utf16 = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
const id3 = (...frames: Buffer[]) => {
  const body = Buffer.concat(frames);
  return Buffer.concat([Buffer.from("ID3"), Buffer.from([3, 0, 0]), sync(body.length), body]);
};
const chunk = (id: string, body: Buffer, big = false) =>
  Buffer.concat([Buffer.from(id), u32(body.length, big), body, Buffer.alloc(body.length % 2)]);
const wav = (...chunks: Buffer[]) => Buffer.concat([Buffer.from("RIFF"), u32(0), Buffer.from("WAVE"), ...chunks]);
const aiff = (...chunks: Buffer[]) => Buffer.concat([Buffer.from("FORM"), u32(0), Buffer.from("AIFF"), ...chunks]);
const tagged = (title: string, composer: string) => wav(chunk("data", Buffer.alloc(7)), chunk("id3 ", id3(frame("TIT2", 1, utf16(title)), frame("TCOM", 1, utf16(composer)))));

function save(path: string, content: Buffer): string {
  const full = join(root, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
  return full;
}
const sheet = (...clips: string[]) =>
  cueSheetDocumentSchema.parse({ productionTitle: "Test", cues: clips.map((c) => ({ cueTitle: c, rawClipName: c, durationSeconds: 10 })) });

describe("music file tags", () => {
  it("reads the ID3 tag placed after the sound of a WAV file", () => {
    const tag = id3(
      frame("TIT2", 1, utf16("Forêt d’hiver")),
      frame("TPE1", 0, Buffer.from("Trio Fictif", "latin1")),
      frame("TCOM", 0, Buffer.from("Zoé Inventée", "latin1")),
      frame("TPUB", 0, Buffer.from("Étiquette Fictive", "latin1")),
      frame("TSRC", 0, Buffer.from("CA-ABC-26-00001")),
      frame("TXXX", 0, Buffer.from("ISWC\0T-123.456.789-0")),
    );
    const path = save("tags/a.wav", wav(chunk("data", Buffer.alloc(5)), chunk("id3 ", tag)));
    expect(readMusicTags(path)).toEqual({
      title: "Forêt d’hiver",
      artist: "Trio Fictif",
      composer: "Zoé Inventée",
      publisherOrLabel: "Étiquette Fictive",
      isrc: "CAABC2600001",
      iswc: "T-123.456.789-0",
    });
  });

  it("never takes the WAV `ISRC` (source) field for a recording code, nor the artist for the composer", () => {
    const list = Buffer.concat([Buffer.from("INFO"), chunk("INAM", Buffer.from("Nuit\0")), chunk("IART", Buffer.from("Duo\0")), chunk("ISRC", Buffer.from("CAABC2600001\0"))]);
    expect(readMusicTags(save("tags/b.wav", wav(chunk("LIST", list))))).toMatchObject({ title: "Nuit", artist: "Duo", composer: null, isrc: null });
  });

  it("reads AIFF names, and ignores values nobody filled", () => {
    expect(readMusicTags(save("tags/c.aif", aiff(chunk("NAME", Buffer.from("Aube"), true))))).toMatchObject({ title: "Aube" });
    expect(readMusicTags(save("tags/d.aif", aiff(chunk("NAME", Buffer.from("Track 01"), true)))).title).toBeNull();
  });

  it("gives nothing for a damaged file", () => {
    const whole = tagged("Aube", "Zoé Inventée");
    for (let cut = 0; cut < whole.length; cut += 3) expect(() => readMusicTags(save("tags/e.wav", whole.subarray(0, cut)))).not.toThrow();
    for (const magic of ["fLaC", "ID3\u0004\0\0", "\0\0\0\u0010ftyp"]) {
      const path = save("tags/f.bin", Buffer.concat([Buffer.from(magic, "latin1"), Buffer.alloc(40, 0xff)]));
      expect(readMusicTags(path)).toMatchObject({ title: null, composer: null });
    }
  });
});

describe("cue sheet completed from the music folder", () => {
  it("finds files in subfolders, under the names an editing session gives them", () => {
    save("find/lib/MX_final_v3.wav", tagged("Forêt", "Zoé Inventée"));
    save("find/Thème.wav".normalize("NFD"), tagged("Thème", "Léo Fictif"));
    save("find/Split.L.wav", tagged("Split", "Ana Fictive"));
    save("find/Split.R.wav", tagged("Split", "Ana Fictive"));
    const { document, stats } = addMediaTags(sheet("MX_final_v3.wav-01", "Thème", "Split", "Absent.wav"), { folder: join(root, "find") });
    expect(document.cues.map((c) => [c.cueTitle, c.composer])).toEqual([
      ["Forêt", "Zoé Inventée"],
      ["Thème", "Léo Fictif"],
      ["Split", "Ana Fictive"],
      ["Absent.wav", null],
    ]);
    expect(stats).toEqual({ filesFound: 3, composersFilled: 3, iswcFilled: 0, ambiguous: 0 });
  });

  it("fills nothing when two files with the same name disagree", () => {
    save("twice/a/Theme.wav", tagged("Theme", "Zoé Inventée"));
    save("twice/b/Theme.wav", tagged("Theme", "Léo Fictif"));
    const { document, stats } = addMediaTags(sheet("Theme.wav"), { folder: join(root, "twice") });
    expect(document.cues[0]!.composer).toBeNull();
    expect(stats.ambiguous).toBe(1);
  });

  it("keeps what a person already wrote, and does not follow links", () => {
    save("keep/Theme.wav", tagged("Autre titre", "Léo Fictif"));
    save("outside/Dehors.wav", tagged("Dehors", "Léo Fictif"));
    symlinkSync(join(root, "outside"), join(root, "keep/link"));
    const input = sheet("Theme.wav", "Dehors.wav");
    input.cues[0]!.composer = "Zoé Inventée";
    const { document } = addMediaTags(input, { folder: join(root, "keep") });
    expect(document.cues[0]).toMatchObject({ cueTitle: "Theme.wav", composer: "Zoé Inventée" });
    expect(document.cues[1]!.composer).toBeNull();
  });
});
