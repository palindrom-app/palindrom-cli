import { CISAC_USAGE_CODE, type CueSheetDocument } from "../types.js";
import { formatCueDuration, normalizeIswc } from "./normalize.js";

export type CueSheetValidationIssue = {
  code:
    | "missing_production_title"
    | "missing_cues"
    | "missing_cue_title"
    | "invalid_duration"
    | "invalid_share"
    | "missing_broadcaster"
    | "missing_air_date"
    | "missing_composer"
    | "missing_iswc";
  severity: "error" | "warning";
  cueIndex?: number;
};

export type CueSheetValidationResult = {
  valid: boolean;
  errors: CueSheetValidationIssue[];
  warnings: CueSheetValidationIssue[];
  totalDurationSeconds: number;
  cueCount: number;
  iswcCoveragePercent: number;
};

/** Exact structural parity with Palindrom's server-side SOCAN/CISAC validator. */
export function validateCueSheet(input: CueSheetDocument): CueSheetValidationResult {
  const errors: CueSheetValidationIssue[] = [];
  const warnings: CueSheetValidationIssue[] = [];

  if (!input.productionTitle.trim()) {
    errors.push({ code: "missing_production_title", severity: "error" });
  }
  if (!input.broadcaster?.trim()) {
    warnings.push({ code: "missing_broadcaster", severity: "warning" });
  }
  if (!input.airDate?.trim()) {
    warnings.push({ code: "missing_air_date", severity: "warning" });
  }
  if (input.cues.length === 0) {
    errors.push({ code: "missing_cues", severity: "error" });
  }

  let totalDurationSeconds = 0;
  let withIswc = 0;

  for (let i = 0; i < input.cues.length; i += 1) {
    const cue = input.cues[i]!;
    if (!cue.cueTitle.trim()) {
      errors.push({ code: "missing_cue_title", severity: "error", cueIndex: i });
    }
    if (!Number.isFinite(cue.durationSeconds) || cue.durationSeconds <= 0) {
      errors.push({ code: "invalid_duration", severity: "error", cueIndex: i });
    } else {
      totalDurationSeconds += Math.round(cue.durationSeconds);
    }
    if (cue.declaredShare !== null && (!Number.isFinite(cue.declaredShare) || cue.declaredShare < 0 || cue.declaredShare > 100)) {
      errors.push({ code: "invalid_share", severity: "error", cueIndex: i });
    }
    if (!cue.composer?.trim()) {
      warnings.push({ code: "missing_composer", severity: "warning", cueIndex: i });
    }
    if (cue.iswc && normalizeIswc(cue.iswc)) {
      withIswc += 1;
    } else {
      warnings.push({ code: "missing_iswc", severity: "warning", cueIndex: i });
    }
  }

  const cueCount = input.cues.length;
  const iswcCoveragePercent = cueCount > 0 ? Math.round((withIswc / cueCount) * 100) : 0;

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    totalDurationSeconds,
    cueCount,
    iswcCoveragePercent,
  };
}

function csvCell(value: string | number | null | undefined): string {
  const str = value === null || value === undefined ? "" : String(value);
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Generates a SOCAN / RapidCue ready CSV cue sheet 100 % offline. */
export function buildSocanCueSheetCsv(sheet: CueSheetDocument, lang: "fr" | "en" = "fr"): string {
  const headers =
    lang === "fr"
      ? [
          "Production",
          "Épisode",
          "No épisode",
          "Maison de production",
          "Diffuseur",
          "Date de diffusion",
          "Territoire",
          "No cue",
          "Titre de l'œuvre",
          "ISWC",
          "Compositeur / Auteur",
          "Éditeur",
          "Code utilisation",
          "Durée",
          "Durée (sec)",
          "Part (%)",
        ]
      : [
          "Production",
          "Episode",
          "Episode No.",
          "Production House",
          "Broadcaster",
          "Air Date",
          "Territory",
          "Cue No.",
          "Cue Title",
          "ISWC",
          "Composer / Writer",
          "Publisher",
          "Usage Code",
          "Duration",
          "Duration (sec)",
          "Share (%)",
        ];

  const rows = sheet.cues.map((cue, idx) =>
    [
      sheet.productionTitle,
      sheet.episodeTitle ?? "",
      sheet.episodeNumber ?? "",
      sheet.producerName ?? "",
      sheet.broadcaster ?? "",
      sheet.airDate ?? "",
      sheet.territory ?? "CA",
      cue.cueNumber ?? String(idx + 1),
      cue.cueTitle,
      cue.iswc ?? "",
      cue.composer ?? "",
      cue.publisherName ?? "",
      CISAC_USAGE_CODE[cue.usageType],
      formatCueDuration(cue.durationSeconds),
      cue.durationSeconds,
      cue.declaredShare ?? "",
    ]
      .map(csvCell)
      .join(","),
  );

  return [headers.map(csvCell).join(","), ...rows].join("\r\n");
}
