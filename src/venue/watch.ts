import { readdirSync, statSync, watch } from "node:fs";
import { basename, join } from "node:path";
import { submitVenueConcerts, type SubmitVenueConcertsResponse } from "../client.js";
import { localIsoDate } from "../safety/text.js";
import { parseBoxOfficeReportFile, type ParsedVenueReport } from "./report.js";

const REPORT_EXT = /\.(csv|tsv|txt|xlsx)$/i;
const MAX_SUBMIT_BATCH = 200;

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
  /** Periodic folder re-scan interval for network drives where fs.watch events do not arrive (default: one minute). */
  pollMs?: number;
};

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const isTemporary = (status: number) => status === 408 || status === 429 || status >= 500;

/** Processes a single local box-office file (CSV/TSV/XLSX) safely: never throws, never auto-submits when tax inclusion is ambiguous. */
export async function processVenueReportFile(
  filePath: string,
  options: Omit<WatchVenueOptions, "directory" | "onOutcome">,
): Promise<WatchFileOutcome> {
  const file = basename(filePath);
  const today = options.today ?? localIsoDate();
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

  const aggregate: SubmitVenueConcertsResponse = { ok: true, added: 0, skippedExisting: 0, skippedUpcoming: 0 };
  for (let i = 0; i < parsed.report.concerts.length; i += MAX_SUBMIT_BATCH) {
    const batch = parsed.report.concerts.slice(i, i + MAX_SUBMIT_BATCH);
    let submitted: Awaited<ReturnType<typeof submitVenueConcerts>>;
    try {
      submitted = await submitVenueConcerts(batch, {
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        fetchImpl: options.fetchImpl,
      });
    } catch (error) {
      return { file, status: "error", error: errorText(error), retry: true };
    }
    if (!submitted.ok) {
      const message = submitted.error.startsWith("HTTP ") ? submitted.error : `HTTP ${submitted.status}: ${submitted.error}`;
      return { file, status: "error", error: message, retry: isTemporary(submitted.status) };
    }
    aggregate.added += submitted.data.added;
    aggregate.skippedExisting += submitted.data.skippedExisting;
    aggregate.skippedUpcoming += submitted.data.skippedUpcoming;
  }

  return { file, status: "submitted", report: parsed.report, submission: aggregate };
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
          if (closed) return;
          options.onOutcome?.(outcome);
          if (outcome.status !== "error" || !outcome.retry) return;
          // Only clear if a newer version of the file has not already superseded this fingerprint.
          if (processedFingerprints.get(name) === fingerprint) {
            processedFingerprints.delete(name);
            if (!timers.has(name)) handleCandidate(name, options.retryMs ?? 60_000);
          }
        });
      }, delayMs),
    );
  };

  const scanDirectory = () => {
    if (closed) return;
    try {
      for (const name of readdirSync(options.directory)) {
        if (!timers.has(name)) handleCandidate(name);
      }
    } catch (error) {
      if (!closed) options.onOutcome?.({ file: options.directory, status: "error", error: errorText(error), retry: true });
    }
  };

  // Process existing files on startup
  scanDirectory();

  let watcher: ReturnType<typeof watch> | null = null;
  try {
    watcher = watch(options.directory, (_eventType, filename) => {
      if (typeof filename === "string") handleCandidate(filename);
      else scanDirectory();
    });
    watcher.on("error", (error) => {
      if (!closed) options.onOutcome?.({ file: options.directory, status: "error", error: errorText(error), retry: true });
    });
  } catch (error) {
    // Some network filesystems do not support fs.watch: periodic polling below still picks up files.
    options.onOutcome?.({ file: options.directory, status: "error", error: errorText(error), retry: true });
  }

  const pollMs = options.pollMs ?? 60_000;
  const pollTimer = pollMs > 0 ? setInterval(scanDirectory, pollMs) : null;

  return {
    close() {
      closed = true;
      watcher?.close();
      if (pollTimer) clearInterval(pollTimer);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
