import { z } from "zod";
import { avrCueSchema } from "./cue/avr.js";

export const PALINDROM_PROFILES = ["producer", "venue"] as const;
export type PalindromProfile = (typeof PALINDROM_PROFILES)[number];

export const CUE_USAGE_TYPES = [
  "main_title",
  "end_title",
  "visual_vocal",
  "visual_instrumental",
  "background_vocal",
  "background_instrumental",
  "logo_bumper",
  "other",
] as const;

export type CueUsageType = (typeof CUE_USAGE_TYPES)[number];

export const CISAC_USAGE_CODE: Record<CueUsageType, string> = {
  main_title: "MT",
  end_title: "ET",
  visual_vocal: "VV",
  visual_instrumental: "VI",
  background_vocal: "BV",
  background_instrumental: "BI",
  logo_bumper: "LT",
  other: "OT",
};

export const cueItemSchema = z.object({
  cueNumber: z.string().trim().max(32).nullable().default(null),
  cueTitle: z.string().trim().min(1).max(200),
  iswc: z.string().trim().max(32).nullable().default(null),
  composer: z.string().trim().max(200).nullable().default(null),
  publisherName: z.string().trim().max(200).nullable().default(null),
  usageType: z.enum(CUE_USAGE_TYPES).default("background_instrumental"),
  durationSeconds: z.number().int().min(1).max(86_400),
  declaredShare: z.number().min(0).max(100).nullable().default(null),
  /** Optional deterministic timeline provenance preserved locally for editors & AI agents (stripped on API submit). */
  timecodeIn: z.string().trim().max(32).nullable().optional(),
  timecodeOut: z.string().trim().max(32).nullable().optional(),
  trackName: z.string().trim().max(120).nullable().optional(),
  rawClipName: z.string().trim().max(260).nullable().optional(),
  /** Read from the music file (`--media`), to help a person identify the work. Kept locally too. */
  mediaFile: z.string().trim().max(260).nullable().optional(),
  artist: z.string().trim().max(200).nullable().optional(),
  isrc: z.string().trim().max(12).nullable().optional(),
  publisherOrLabel: z.string().trim().max(200).nullable().optional(),
  /** Written by a person, only for the AVR+ export. Kept locally too. */
  avr: avrCueSchema.optional(),
});

export type CueItem = z.infer<typeof cueItemSchema>;

export const cueSheetDocumentSchema = z.object({
  productionTitle: z.string().trim().max(200).default(""),
  episodeTitle: z.string().trim().max(200).nullable().default(null),
  episodeNumber: z.string().trim().max(40).nullable().default(null),
  broadcaster: z.string().trim().max(120).nullable().default(null),
  airDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().default(null),
  territory: z.string().trim().max(8).default("CA"),
  socanSubmittedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().default(null),
  producerName: z.string().trim().max(160).nullable().optional(),
  sourceFormat: z.enum(["protools", "edl", "fcpxml", "csv", "premiere", "manual"]).optional(),
  cues: z.array(cueItemSchema).default([]),
});

export type CueSheetDocument = z.infer<typeof cueSheetDocumentSchema>;

export const venueConcertItemSchema = z.object({
  artist: z.string().trim().min(1).max(200),
  performedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  startTime: z.string().trim().max(20).optional().default(""),
  amountBeforeTaxes: z.number().min(0).nullable().optional(),
  isFree: z.boolean().optional().default(false),
  promoter: z.string().trim().max(300).nullable().optional(),
});

export type VenueConcertItem = z.infer<typeof venueConcertItemSchema>;

export const venueConcertsDocumentSchema = z.object({
  concerts: z.array(venueConcertItemSchema).min(1),
  taxes: z.enum(["excluded", "unknown"]).optional(),
  amountColumn: z.string().optional(),
  skippedRows: z.number().int().min(0).optional(),
  upcoming: z.number().int().min(0).optional(),
});

export type VenueConcertsDocument = z.infer<typeof venueConcertsDocumentSchema>;
