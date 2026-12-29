import { readdirSync, statSync, watch } from "node:fs";
import { basename, join } from "node:path";
import { submitVenueConcerts, type SubmitVenueConcertsResponse } from "../client.js";
import { parseBoxOfficeReportFile, type ParsedVenueReport } from "./report.js";

const REPORT_EXT = /\.(csv|tsv|txt|xlsx)$/i;

export type WatchFileOutcome =
  | {
      file: string;
      status: "parsed" | "submitted" | "needs_tax_confirmation" | "no_past_concerts";
      report: ParsedVenueReport;
      submission?: SubmitVenueConcertsResponse;
    }
  | {
      file: string;
      status: "error";
      error: string;
      /** The same file may pass later: network down, server restarting, file still open. */
      retry?: boolean;
    };

export type WatchVenueOptions = {
  directory: string;
  today?: string;
  taxesIncluded?: boolean;
  associationMember?: boolean;
  submit?: boolean;
  apiKey?: string | null;
  apiUrl?: string;
  fetchImpl?: typeof fetch;
  onOutcome?: (outcome: WatchFileOutcome) => void;
  /** Wait before trying a failed file again (default: one minute). */
  retryMs?: number;
};

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const isTemporary = (status: number) => status === 408 || status === 429 || status >= 500;

/** Processes a single local box-office file (CSV/TSV/XLSX) safely: never throws, never auto-submits when tax inclusion is ambiguous. */
export async function processVenueReportFile(
  filePath: string,
  options: Omit<WatchVenueOptions, "directory" | "onOutcome">,
): Promise<WatchFileOutcome> {
  const file = basename(filePath);
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  let parsed: ReturnType<typeof parseBoxOfficeReportFile>;
  try {
    parsed = parseBoxOfficeReportFile(filePath, {
      today,
      taxesIncluded: options.taxesIncluded,
      associationMember: options.associationMember,
    });
  } catch (error) {
    return { file, status: "error", error: errorText(error), retry: true };
  }

  if (!parsed.ok) {
    return { file, status: "error", error: parsed.error };
  }

  if (parsed.report.concerts.length === 0) {
    return { file, status: "no_past_concerts", report: parsed.report };
  }

  if (!options.submit) {
    return { file, status: "parsed", report: parsed.report };
  }

  // Palindrom invariant: ambiguous taxes are asked, never guessed.
  if (parsed.report.taxes === "unknown") {
    return { file, status: "needs_tax_confirmation", report: parsed.report };
  }

  if (!options.apiKey || !options.apiUrl) {
    return { file, status: "error", error: "Missing PALINDROM_API_KEY for --submit." };
  }

  let submitted: Awaited<ReturnType<typeof submitVenueConcerts>>;
  try {
    submitted = await submitVenueConcerts(parsed.report.concerts, {
      apiKey: options.apiKey,
      apiUrl: options.apiUrl,
      fetchImpl: options.fetchImpl,
    });
  } catch (error) {
    return { file, status: "error", error: errorText(error), retry: true };
  }

  if (!submitted.ok) {
    return { file, status: "error", error: `HTTP ${submitted.status}: ${submitted.error}`, retry: isTemporary(submitted.status) };
  }

  return { file, status: "submitted", report: parsed.report, submission: submitted.data };
}

/** Scans all eligible report files currently in `directory` once and returns their outcomes. */
export async function scanVenueFolderOnce(options: WatchVenueOptions): Promise<WatchFileOutcome[]> {
  const entries = readdirSync(options.directory)
    .filter((name) => !name.startsWith(".") && !name.startsWith("~$") && REPORT_EXT.test(name))
    .sort();

  const outcomes: WatchFileOutcome[] = [];
  for (const name of entries) {
    const fullPath = join(options.directory, name);
    try {
      if (!statSync(fullPath).isFile()) continue;
    } catch {
      continue;
    }
    const outcome = await processVenueReportFile(fullPath, options);
    outcomes.push(outcome);
    options.onOutcome?.(outcome);
  }
  return outcomes;
}

/** Watches a local folder continuously for new/updated `.csv`, `.tsv`, `.txt`, or `.xlsx` box-office reports. */
export function startVenueFolderWatch(options: WatchVenueOptions): { close(): void } {
  const processedFingerprints = new Map<string, string>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  let closed = false;

  // Debounce (400 ms): Excel and browsers write a file in several steps.
  const handleCandidate = (name: string, delayMs = 400) => {
    if (!name || name.startsWith(".") || name.startsWith("~$") || !REPORT_EXT.test(name)) return;
    const fullPath = join(options.directory, name);
    const existingTimer = timers.get(name);
    if (existingTimer) clearTimeout(existingTimer);

    timers.set(
      name,
      setTimeout(() => {
        timers.delete(name);
        let fingerprint: string;
        try {
          const st = statSync(fullPath);
          if (!st.isFile() || st.size === 0) return;
          fingerprint = `${st.size}:${Math.trunc(st.mtimeMs)}`;
        } catch {
          return;
        }
        if (processedFingerprints.get(name) === fingerprint) return;
        processedFingerprints.set(name, fingerprint);
        void processVenueReportFile(fullPath, options).then((outcome) => {
          options.onOutcome?.(outcome);
          if (closed || outcome.status !== "error" || !outcome.retry) return;
          processedFingerprints.delete(name);
          // A newer version of the file is already waiting for its turn.
          if (!timers.has(name)) handleCandidate(name, options.retryMs ?? 60_000);
        });
      }, delayMs),
    );
  };

  // Process existing files on startup
  for (const name of readdirSync(options.directory)) {
    handleCandidate(name);
  }

  const watcher = watch(options.directory, (_eventType, filename) => {
    if (typeof filename === "string") handleCandidate(filename);
  });

  return {
    close() {
      closed = true;
      watcher.close();
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
