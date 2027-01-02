import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "./safety/files.js";
import { callPalindrom } from "./safety/request.js";
import type { CueSheetDocument, PalindromProfile, VenueConcertItem } from "./types.js";

export const DEFAULT_API_URL = "https://app.palindrom.ca";
export const PRODUCER_KEY_PREFIX = "palindrom_producer_";
export const VENUE_KEY_PREFIX = "palindrom_venue_";
export const SOCIETY_KEY_PREFIX = "palindrom_society_";

export type LocalConfig = {
  apiKey?: string;
  apiUrl?: string;
};

export function configPath(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "palindrom", "config.json");
}

export function readLocalConfig(): LocalConfig {
  const path = configPath();
  if (!existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    return {
      apiKey: typeof raw.apiKey === "string" ? raw.apiKey : undefined,
      apiUrl: typeof raw.apiUrl === "string" ? raw.apiUrl : undefined,
    };
  } catch {
    return {};
  }
}

export function writeLocalConfig(config: LocalConfig): string {
  const path = configPath();
  writeFileAtomic(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
  return path;
}

export function clearLocalConfig(): boolean {
  const path = configPath();
  if (!existsSync(path)) return false;
  unlinkSync(path);
  return true;
}

export function resolveCredentials(overrides?: { apiKey?: string; apiUrl?: string }): {
  apiKey: string | null;
  apiUrl: string;
} {
  const stored = readLocalConfig();
  const apiKey = overrides?.apiKey?.trim() || process.env.PALINDROM_API_KEY?.trim() || stored.apiKey?.trim() || null;
  const apiUrl = (
    overrides?.apiUrl?.trim() ||
    process.env.PALINDROM_API_URL?.trim() ||
    stored.apiUrl?.trim() ||
    DEFAULT_API_URL
  ).replace(/\/+$/, "");
  return { apiKey, apiUrl };
}

/** Auto-detects the Palindrom role/profile strictly from the key prefix. */
export function detectProfileFromApiKey(apiKey: string | null | undefined): PalindromProfile | null {
  if (!apiKey) return null;
  if (apiKey.startsWith(PRODUCER_KEY_PREFIX)) return "producer";
  if (apiKey.startsWith(VENUE_KEY_PREFIX)) return "venue";
  return null;
}

export type SubmitCueSheetResponse = {
  ok: true;
  sheetId: string;
  fingerprintCode: string;
  proofPath: string;
  proofUrl: string;
  sealedKeyId: string;
  totalDurationSeconds: number;
  cueCount: number;
  iswcCoveragePercent: number;
  warnings: Array<{ code: string; severity: string; cueIndex?: number }>;
};

export async function submitCueSheet(
  doc: CueSheetDocument,
  options: { apiKey: string; apiUrl: string; fetchImpl?: typeof fetch },
): Promise<{ ok: true; data: SubmitCueSheetResponse } | { ok: false; status: number; error: string }> {
  if (!options.apiKey.startsWith(PRODUCER_KEY_PREFIX)) {
    return {
      ok: false,
      status: 401,
      error: `Expected a producer API key starting with "${PRODUCER_KEY_PREFIX}".`,
    };
  }
  // Strip local-only NLE provenance fields before transmitting over HTTPS.
  const payload = {
    productionTitle: doc.productionTitle,
    episodeTitle: doc.episodeTitle,
    episodeNumber: doc.episodeNumber,
    broadcaster: doc.broadcaster,
    airDate: doc.airDate,
    territory: doc.territory,
    socanSubmittedOn: doc.socanSubmittedOn,
    cues: doc.cues.map((c) => ({
      cueNumber: c.cueNumber,
      cueTitle: c.cueTitle,
      iswc: c.iswc,
      composer: c.composer,
      publisherName: c.publisherName,
      usageType: c.usageType,
      durationSeconds: c.durationSeconds,
      declaredShare: c.declaredShare,
    })),
  };

  const { response, json } = await callPalindrom(options, "/api/producers/cue-sheets", { body: JSON.stringify(payload) });
  if (!response.ok || !json || json.ok === false) {
    return {
      ok: false,
      status: response.status,
      error: (typeof json?.error === "string" && json.error) || `HTTP ${response.status}`,
    };
  }
  return { ok: true, data: json as unknown as SubmitCueSheetResponse };
}

export type SubmitVenueConcertsResponse = {
  ok: true;
  added: number;
  skippedExisting: number;
  skippedUpcoming: number;
};

const MAX_VENUE_SUBMIT_BATCH = 200;

export async function submitVenueConcerts(
  concerts: readonly VenueConcertItem[],
  options: { apiKey: string; apiUrl: string; fetchImpl?: typeof fetch },
): Promise<{ ok: true; data: SubmitVenueConcertsResponse } | { ok: false; status: number; error: string }> {
  if (!options.apiKey.startsWith(VENUE_KEY_PREFIX)) {
    return {
      ok: false,
      status: 401,
      error: `Expected a venue ticketing API key starting with "${VENUE_KEY_PREFIX}".`,
    };
  }
  const aggregate: SubmitVenueConcertsResponse = { ok: true, added: 0, skippedExisting: 0, skippedUpcoming: 0 };
  for (let i = 0; i < concerts.length; i += MAX_VENUE_SUBMIT_BATCH) {
    const batch = concerts.slice(i, i + MAX_VENUE_SUBMIT_BATCH);
    const payload = {
      concerts: batch.map((c) => ({
        artist: c.artist,
        performedOn: c.performedOn,
        startTime: c.startTime || undefined,
        amountBeforeTaxes: c.amountBeforeTaxes ?? undefined,
        isFree: c.isFree,
        promoter: c.promoter ?? undefined,
      })),
    };

    const { response, json } = await callPalindrom(options, "/api/venues/ticketing", { body: JSON.stringify(payload) });
    if (!response.ok || !json || json.ok === false) {
      return {
        ok: false,
        status: response.status,
        error: (typeof json?.error === "string" && json.error) || `HTTP ${response.status}`,
      };
    }
    const data = json as unknown as SubmitVenueConcertsResponse;
    aggregate.added += data.added;
    aggregate.skippedExisting += data.skippedExisting;
    aggregate.skippedUpcoming += data.skippedUpcoming;
  }
  return { ok: true, data: aggregate };
}
