import { describe, expect, it } from "vitest";
import { cleanClipTitle, normalizeIswc, parseCueDurationSeconds } from "../src/cue/normalize.js";
import { extractCueSheet } from "../src/cue/parsers.js";
import { buildSocanCueSheetCsv, validateCueSheet } from "../src/cue/validate.js";

const PRO_TOOLS_SAMPLE = `SESSION NAME:\tHiver_Ep01_MixFinal
SAMPLE RATE:\t48000.000000
BIT DEPTH:\t24-bit
SESSION START TIMECODE:\t01:00:00:00
TIMECODE FORMAT:\t24 Frame

T R A C K  L I S T I N G
TRACK NAME:\tDX 1 (Dialogue)
CHANNEL \tEVENT   \tCLIP NAME                     \tSTART TIME    \tEND TIME      \tDURATION     \tSTATE
1       \t1       \tScene01_Boom_01.wav           \t01:00:05:00   \t01:00:25:00   \t00:00:20:00  \tUnmuted

TRACK NAME:\tMX 1 (Musique)
CHANNEL \tEVENT   \tCLIP NAME                     \tSTART TIME    \tEND TIME      \tDURATION     \tSTATE
1       \t1       \t1M1_Generique_Debut_FINAL_48k.wav\t01:00:00:00   \t01:00:45:00   \t00:00:45:00  \tUnmuted
1       \t2       \t(fade in)                     \t01:00:45:00   \t01:00:46:00   \t00:00:01:00  \tUnmuted
1       \t3       \tM02_Nuit_Sur_Le_Fleuve_v3.wav \t01:05:10:00   \t01:06:42:00   \t00:01:32:00  \tUnmuted
`;

const EDL_SAMPLE = `TITLE: DISTRICT_NORD_EP04
FCM: NON-DROP FRAME

001  AX       V     C        00:00:00:00 00:01:00:00 01:00:00:00 01:01:00:00
* FROM CLIP NAME: CAM_A_001.MOV

002  AX       AA    C        00:00:00:00 00:00:45:00 01:00:00:00 01:00:45:00
* FROM CLIP NAME: MT_Theme_Principal_FINAL.wav

003  AX       A1    C        00:00:10:00 00:01:15:12 01:04:00:00 01:05:05:12
* FROM CLIP NAME: M03_Poursuite_Ruelle_48k.aif
`;

const FCPXML_SAMPLE = `<?xml version="1.0" encoding="UTF-8"?>
<fcpxml version="1.10">
  <project name="Les Nuits Blanches">
    <sequence format="r1">
      <spine>
        <asset-clip name="CAM_01.mov" role="video" offset="0s" duration="2400/24s"/>
        <asset-clip name="M01_Ouverture_FINAL.wav" audioRole="music" offset="0s" duration="1080/24s"/>
        <audio name="End_Credits_Theme.wav" role="music.score" offset="2400/24s" duration="1440/24s"/>
      </spine>
    </sequence>
  </project>
</fcpxml>
`;

const RESOLVE_CSV_SAMPLE = `Record In,Record Out,Duration,V,Name,Notes
01:00:00:00,01:00:30:00,00:00:30:00,V1,A001_C001.braw,
01:00:00:00,01:00:45:00,00:00:45:00,A1,M01_Theme_Ouverture_v2.wav,
01:02:00:00,01:03:15:00,00:01:15:00,A2,M02_Balade_Montreal.wav,
`;

describe("cue normalization", () => {
  it("normalizes ISWC, durations, and raw NLE clip titles deterministically", () => {
    expect(normalizeIswc("T1234567890")).toBe("T-123.456.789-0");
    expect(parseCueDurationSeconds("01:30")).toBe(90);
    expect(parseCueDurationSeconds("1080/24s")).toBe(45);
    expect(cleanClipTitle("1M1_Generique_Debut_FINAL_48k.wav")).toBe("Generique Debut");
    expect(cleanClipTitle("M02_Nuit_Sur_Le_Fleuve_v3.wav")).toBe("Nuit Sur Le Fleuve");
  });
});

describe("NLE/DAW cue sheet parsers", () => {
  it("extracts music tracks deterministically from Pro Tools Session Info .txt", () => {
    const res = extractCueSheet(PRO_TOOLS_SAMPLE, {
      filename: "session.txt",
      trackFilter: /^MX/i,
    });
    expect(res.format).toBe("protools");
    expect(res.document.productionTitle).toBe("Hiver_Ep01_MixFinal");
    expect(res.document.cues).toHaveLength(2);
    expect(res.document.cues[0]).toMatchObject({
      cueTitle: "Generique Debut",
      usageType: "main_title",
      durationSeconds: 45,
      timecodeIn: "01:00:00:00",
      timecodeOut: "01:00:45:00",
      rawClipName: "1M1_Generique_Debut_FINAL_48k.wav",
    });
    expect(res.document.cues[1]).toMatchObject({
      cueTitle: "Nuit Sur Le Fleuve",
      durationSeconds: 92,
    });
    expect(res.stats.totalDurationSeconds).toBe(137);
  });

  it("extracts audio edits from CMX 3600 EDL while ignoring video-only edits", () => {
    const res = extractCueSheet(EDL_SAMPLE, { filename: "ep04.edl", fps: 24 });
    expect(res.format).toBe("edl");
    expect(res.document.productionTitle).toBe("DISTRICT_NORD_EP04");
    expect(res.document.cues).toHaveLength(2);
    expect(res.document.cues[0]).toMatchObject({
      cueTitle: "MT Theme Principal",
      usageType: "main_title",
      durationSeconds: 45,
    });
    expect(res.document.cues[1]).toMatchObject({
      cueTitle: "Poursuite Ruelle",
      durationSeconds: 66,
    });
  });

  it("extracts music clips from FCPXML rational durations", () => {
    const res = extractCueSheet(FCPXML_SAMPLE, { filename: "timeline.fcpxml" });
    expect(res.format).toBe("fcpxml");
    expect(res.document.productionTitle).toBe("Les Nuits Blanches");
    expect(res.document.cues).toHaveLength(2);
    expect(res.document.cues[0]).toMatchObject({
      cueTitle: "Ouverture",
      usageType: "main_title",
      durationSeconds: 45,
    });
    expect(res.document.cues[1]).toMatchObject({
      cueTitle: "End Credits Theme",
      usageType: "end_title",
      durationSeconds: 60,
    });
  });

  it("extracts audio rows from DaVinci Resolve Edit Index CSV and exports safe SOCAN CSV", () => {
    const res = extractCueSheet(RESOLVE_CSV_SAMPLE, {
      filename: "resolve-index.csv",
      productionTitle: "=DangerProd",
      broadcaster: "ICI Radio-Canada Télé",
      airDate: "2026-10-15",
    });
    expect(res.format).toBe("csv");
    expect(res.document.cues).toHaveLength(2);
    expect(res.stats.totalDurationSeconds).toBe(120);

    const validation = validateCueSheet(res.document);
    expect(validation.valid).toBe(true);
    expect(validation.warnings.some((w) => w.code === "missing_iswc")).toBe(true);

    const csv = buildSocanCueSheetCsv(res.document, "fr");
    // Formula injection must be neutralized with leading single quote.
    expect(csv).toContain("'=DangerProd");
    expect(csv).toContain(",MT,00:45,45,");
  });
});
