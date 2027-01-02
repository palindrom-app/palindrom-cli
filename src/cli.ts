import { realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  clearLocalConfig,
  DEFAULT_API_URL,
  detectProfileFromApiKey,
  resolveCredentials,
  SOCIETY_KEY_PREFIX,
  submitCueSheet,
  submitVenueConcerts,
  writeLocalConfig,
} from "./client.js";
import { buildAvrCueSheet } from "./cue/avr.js";
import { formatCueDuration, parseIsoDate } from "./cue/normalize.js";
import { extractCueFile, type ExtractFileOptions, type ExtractFileResult } from "./cue/file.js";
import { SUPPORTED_CUE_FORMATS, type SupportedCueFormat } from "./cue/parsers.js";
import { buildSocanCueSheetCsv, validateCueSheet } from "./cue/validate.js";
import { scanCueFolder, startCueFolderWatch, type CueWatchOutcome } from "./cue/watch.js";
import { startMcpStdioServer } from "./mcp/stdio.js";
import { readInputFile } from "./safety/files.js";
import { createTrackFilter } from "./safety/filter.js";
import { readSecret } from "./safety/prompt.js";
import { assertSecureUrl } from "./safety/request.js";
import { localIsoDate, printable } from "./safety/text.js";
import {
  type CueSheetDocument,
  cueSheetDocumentSchema,
  PALINDROM_PROFILES,
  type PalindromProfile,
  venueConcertsDocumentSchema,
} from "./types.js";
import { runSociety } from "./society/command.js";
import { VERSION } from "./version.js";
import { askInTerminal, BAR_FLAGS, formatBarReport, quoteBar, readBarFlags } from "./venue/bar.js";
import { parseBoxOfficeReportFile } from "./venue/report.js";
import { toSportsReport } from "./venue/sports.js";
import { scanVenueFolderOnce, startVenueFolderWatch, type WatchFileOutcome } from "./venue/watch.js";

type ParsedArgs = {
  positionals: string[];
  flags: Record<string, string | boolean>;
};

const BOOLEAN_FLAGS = new Set([
  "help",
  "version",
  "json",
  "once",
  "submit",
  "taxes-included",
  "association-member",
]);

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq >= 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith("-")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else if (arg === "-v") {
      flags.version = true;
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function requireStrFlag(flags: Record<string, string | boolean>, key: string, asJson: boolean): string | undefined {
  if (flags[key] === undefined) return undefined;
  const v = strFlag(flags, key);
  if (v === undefined) fail(`Missing value for --${key}.`, asJson);
  return v;
}

function boolFlag(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true || flags[key] === "true";
}

function rejectUnknownFlags(flags: Record<string, string | boolean>, allowed: readonly string[], asJson: boolean): void {
  const unknown = Object.keys(flags).find((flag) => !allowed.includes(flag));
  if (unknown) fail(`Unknown option --${unknown}.`, asJson);
}

function validLangFlag(flags: Record<string, string | boolean>, fallback: "fr" | "en", asJson: boolean): "fr" | "en" {
  const raw = requireStrFlag(flags, "lang", asJson);
  if (raw === undefined) return fallback;
  if (raw !== "fr" && raw !== "en") fail(`Invalid --lang "${raw}". Expected "fr" or "en".`, asJson);
  return raw;
}

function formatHttpError(status: number, error: string): string {
  return error.startsWith("HTTP ") ? error : `HTTP ${status}: ${error}`;
}

function readJsonFile(path: string, asJson: boolean): unknown {
  try {
    return JSON.parse(readInputFile(path).toString("utf8")) as unknown;
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error), asJson, 2);
  }
}

function writeOutFile(path: string, content: string, asJson: boolean): void {
  try {
    writeFileSync(path, content, "utf8");
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error), asJson);
  }
}

function validIsoDateFlag(flags: Record<string, string | boolean>, key: string, asJson: boolean): string | null {
  const raw = strFlag(flags, key);
  if (raw === undefined) {
    if (flags[key] !== undefined) fail(`Invalid --${key} value. Expected YYYY-MM-DD.`, asJson);
    return null;
  }
  const iso = parseIsoDate(raw);
  if (!iso) fail(`Invalid --${key} value "${raw}". Expected YYYY-MM-DD.`, asJson);
  return iso;
}

function cueExtractOptions(flags: Record<string, string | boolean>, asJson: boolean): ExtractFileOptions {
  let fps: number | undefined;
  if (flags.fps !== undefined) {
    fps = Number(requireStrFlag(flags, "fps", asJson));
    if (!Number.isFinite(fps) || fps <= 0) fail("Invalid --fps value.", asJson);
  }
  const mediaFolder = requireStrFlag(flags, "media", asJson);
  if (flags.media !== undefined && !mediaFolder) fail("Missing folder after --media.", asJson);
  const airDate = validIsoDateFlag(flags, "air-date", asJson);
  const trackPattern = requireStrFlag(flags, "track", asJson);
  let trackFilter = null;
  if (trackPattern) {
    try {
      trackFilter = createTrackFilter(trackPattern);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error), asJson);
    }
  }
  const rawFormat = requireStrFlag(flags, "format", asJson);
  if (flags.format !== undefined && (!rawFormat || !SUPPORTED_CUE_FORMATS.includes(rawFormat as SupportedCueFormat))) {
    fail(`Invalid --format "${String(rawFormat ?? "")}". Expected: ${SUPPORTED_CUE_FORMATS.join(", ")}.`, asJson);
  }
  return {
    format: (rawFormat as SupportedCueFormat | undefined) ?? "auto",
    fps,
    trackFilter,
    productionTitle: requireStrFlag(flags, "title", asJson),
    episodeTitle: requireStrFlag(flags, "episode", asJson) ?? null,
    broadcaster: requireStrFlag(flags, "broadcaster", asJson) ?? null,
    airDate,
    mediaFolder,
    sequence: requireStrFlag(flags, "sequence", asJson),
  };
}

function printHelp(): void {
  process.stdout.write(`palindrom v${VERSION} — Local-first CLI & MCP for AV cue sheets, venue box-office reports and society statements

Usage:
  palindrom cue extract <file> [--format auto|protools|edl|fcpxml|csv] [--fps 24] [--track <regex>]
                               [--title <str>] [--episode <str>] [--broadcaster <str>] [--air-date YYYY-MM-DD]
                               [--sequence <name>] [--media <folder>] [--out <file.json>] [--json]
                               (--media: reads titles, composers and codes written in the music files, never the sound)
  palindrom cue watch <folder> --out <other folder> [--once] [--interval <seconds>] [--sequence <name>] [--track <regex>]
                               [--title <str>] [--broadcaster <str>] [--media <folder>] [--lang fr|en] [--json]
                               (prepares a cue sheet for each new or changed .prproj, .ptx, .edl, .fcpxml or Pro Tools .txt)
  palindrom cue validate <file.json> [--json]
  palindrom cue export <file.json> [--lang fr|en] [--out <file.csv>]
  palindrom cue export <file.json> --format avr --category <code> --duration HH:MM:SS --country <CA,FR>
                               (--year <YYYY> | --first-release YYYY-MM-DD) --role <code> --provider <name>
                               --email <address> --prepared-by <name> --reference <your number>
                               [--season <str>] [--classification O|R|D] [--date YYYY-MM-DD] [--out <file.json>] [--json]
                               (CISAC's AVR+ 1.0: says what is missing, never guesses it)
  palindrom cue submit <file.json> [--api-url <url>] [--json]

  palindrom venue parse <report.csv|xlsx> [--taxes-included] [--association-member] [--today YYYY-MM-DD]
                                          [--event concert|sports] [--out <file.json>] [--json]
  palindrom venue bar [--lang fr|en]            (bars and clubs: asks a few questions, sends nothing)
                      [--open-days 1-7] [--months 1-12] [--dance-capacity <people>] [--karaoke-days 0-7]
                      [--performer-fees <$ per year>] [--area <m²>] [--out <file.json>] [--json]
  palindrom venue submit <concerts.json> [--api-url <url>] [--json]
  palindrom venue watch <dir> [--submit] [--once] [--interval <seconds>] [--taxes-included] [--association-member]
                              [--api-url <url>] [--json]

  palindrom society members [--json]
  palindrom society approve <id> [<id> ...] | refuse <id> [<id> ...]
  palindrom society check <file.csv|xlsx> --member-column <name> [--json]
  palindrom society send <file.csv|xlsx> --member-column <name> [--json]
  palindrom society watch <dir> --member-column <name> [--once] [--interval <seconds>] [--json]

  palindrom mcp [--profile producer|venue]
  palindrom auth login [--api-url <url>]        (asks for the key without showing it, or reads it: < key.txt)
  palindrom auth status [--json]
  palindrom auth logout

Environment:
  PALINDROM_API_KEY   Scoped key (palindrom_producer_..., palindrom_venue_... or palindrom_society_...)
  PALINDROM_API_URL   Palindrom server URL (default: ${DEFAULT_API_URL})
  PALINDROM_OUTPUT_DIR   Folder where the MCP server may write CSV files (default: home folder)
  PALINDROM_MCP_SUBMIT   "allow": the MCP server submits without asking you first
`);
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(message: string, asJson: boolean, code = 1): never {
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
  } else {
    process.stderr.write(`Error: ${printable(message)}\n`);
  }
  process.exit(code);
}

/** Societies have no MCP profile: an assistant never gets to read a whole distribution. */
function keyOwner(apiKey: string | null): PalindromProfile | "society" | null {
  return apiKey?.startsWith(SOCIETY_KEY_PREFIX) ? "society" : detectProfileFromApiKey(apiKey);
}

const AVR_FLAGS = [
  "category", "duration", "year", "first-release", "country", "season",
  "role", "provider", "email", "prepared-by", "reference", "classification", "date",
] as const;

/** Where the mistake is: "cues.3.avr.work.parties.0.society: unknown code". */
function issueText(error: { issues: ReadonlyArray<{ path: readonly PropertyKey[]; message: string }> }): string {
  const issue = error.issues[0];
  return issue ? [issue.path.join("."), issue.message].filter(Boolean).join(": ") : "schema error";
}

function exportAvr(sheet: CueSheetDocument, flags: Record<string, string | boolean>, asJson: boolean): void {
  const given = (flag: (typeof AVR_FLAGS)[number]) => requireStrFlag(flags, flag, asJson);
  const result = buildAvrCueSheet(
    sheet,
    {
      category: given("category"),
      duration: given("duration"),
      year: given("year"),
      firstRelease: given("first-release"),
      countries: given("country"),
      season: given("season"),
      role: given("role"),
      provider: given("provider"),
      email: given("email"),
      preparedBy: given("prepared-by"),
      reference: given("reference"),
      classification: given("classification"),
      date: given("date"),
    },
    localIsoDate(),
  );
  if (!result.ok) {
    if (asJson) {
      printJson({ ok: false, error: "AVR+ needs more facts", problems: result.problems });
    } else {
      process.stderr.write(`AVR+ needs more facts. Nothing was written.\n${result.problems.map((text) => `  - ${printable(text)}\n`).join("")}`);
    }
    process.exit(2);
  }
  const { avr, worksLeftOut } = result;
  const outPath = requireStrFlag(flags, "out", asJson);
  if (outPath) writeOutFile(outPath, `${JSON.stringify(avr, null, 2)}\n`, asJson);
  if (asJson) {
    printJson({ ok: true, ...(outPath ? { writtenTo: outPath } : { avr }), cueCount: sheet.cues.length, worksLeftOut });
    return;
  }
  if (outPath) process.stdout.write(`Exported AVR+ 1.0 (${sheet.cues.length} cues) -> ${outPath}\n`);
  else printJson(avr);
  if (worksLeftOut.length > 0) {
    process.stderr.write(
      `Note: composer, publisher and ISWC are not in the file for cue ${worksLeftOut.join(", ")}. AVR+ only takes them with each party's share and society: add a "work" in the cue's "avr" block (see the README).\n`,
    );
  }
}

export async function runCli(argv: readonly string[]): Promise<void> {
  const { positionals, flags } = parseArgs(argv);
  const asJson = boolFlag(flags, "json");

  if (boolFlag(flags, "version")) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (boolFlag(flags, "help") || positionals.length === 0) {
    printHelp();
    return;
  }

  const [domain, action, target, ...others] = positionals;

  if (domain === "mcp") {
    rejectUnknownFlags(flags, ["profile", "json"], asJson);
    const rawProfile = requireStrFlag(flags, "profile", asJson);
    let profile: PalindromProfile | undefined;
    if (rawProfile !== undefined) {
      if (!PALINDROM_PROFILES.includes(rawProfile as PalindromProfile)) {
        fail(`Invalid --profile "${rawProfile}". Expected "producer" or "venue".`, asJson);
      }
      profile = rawProfile as PalindromProfile;
    }
    startMcpStdioServer(profile);
    return;
  }

  if (domain === "auth") {
    if (action === "login") {
      rejectUnknownFlags(flags, ["key", "api-url", "json"], asJson);
      const visible = requireStrFlag(flags, "key", asJson);
      if (visible) process.stderr.write("Warning: --key stays in your shell history. Next time, run `palindrom auth login` alone.\n");
      let apiKey: string;
      try {
        apiKey = visible ?? (await readSecret("Palindrom API key (hidden): "));
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error), asJson);
      }
      if (!apiKey) fail("Missing API key: palindrom_producer_..., palindrom_venue_... or palindrom_society_...", asJson);
      const detected = keyOwner(apiKey);
      if (!detected) fail("Key must start with palindrom_producer_, palindrom_venue_ or palindrom_society_.", asJson);
      const apiUrl = requireStrFlag(flags, "api-url", asJson) ?? DEFAULT_API_URL;
      try {
        assertSecureUrl(apiUrl);
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error), asJson);
      }
      let savedAt: string;
      try {
        savedAt = writeLocalConfig({ apiKey, apiUrl });
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error), asJson);
      }
      if (asJson) {
        printJson({ ok: true, profile: detected, apiUrl, configPath: savedAt });
      } else {
        process.stdout.write(`Saved ${detected} key to ${savedAt} (${apiUrl}).\n`);
      }
      return;
    }
    if (action === "logout") {
      rejectUnknownFlags(flags, ["json"], asJson);
      let removed: boolean;
      try {
        removed = clearLocalConfig();
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error), asJson);
      }
      if (asJson) {
        printJson({ ok: true, removed });
      } else {
        process.stdout.write(removed ? "Removed saved Palindrom credentials.\n" : "No saved credentials found.\n");
      }
      return;
    }
    if (action === "status" || !action) {
      rejectUnknownFlags(flags, ["json"], asJson);
      const creds = resolveCredentials();
      const profile = keyOwner(creds.apiKey);
      const status = {
        authenticated: Boolean(creds.apiKey),
        profile,
        keyPrefix: creds.apiKey ? `${creds.apiKey.slice(0, 22)}...` : null,
        apiUrl: creds.apiUrl,
      };
      if (asJson) {
        printJson(status);
      } else {
        process.stdout.write(
          status.authenticated
            ? `Authenticated (${status.profile}) · ${status.keyPrefix} · ${status.apiUrl}\n`
            : `Not authenticated (offline mode). Server: ${status.apiUrl}\n`,
        );
      }
      return;
    }
    fail(`Unknown auth subcommand "${action}".`, asJson);
  }

  if (domain === "society") {
    try {
      process.exitCode = await runSociety(action, target, flags, others);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error), asJson);
    }
    return;
  }

  if (domain === "cue") {
    if (action === "extract") {
      rejectUnknownFlags(
        flags,
        ["format", "fps", "track", "title", "episode", "broadcaster", "air-date", "sequence", "media", "out", "json"],
        asJson,
      );
      if (!target) fail("Missing input file path (Premiere Pro .prproj, Pro Tools .ptx or .txt, .edl, .fcpxml, or .csv).", asJson);
      const options = cueExtractOptions(flags, asJson);
      let result: ExtractFileResult;
      try {
        result = extractCueFile(target, options);
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error), asJson);
      }
      const media = result.media;

      const outPath = requireStrFlag(flags, "out", asJson);
      if (outPath) {
        writeOutFile(outPath, `${JSON.stringify(result.document, null, 2)}\n`, asJson);
      }

      if (asJson) {
        printJson({ ...result, writtenTo: outPath ?? null });
      } else if (outPath) {
        process.stdout.write(
          `Extracted ${result.stats.extractedCues} cues (${formatCueDuration(result.stats.totalDurationSeconds)}) from ${result.format} -> ${outPath}\n`,
        );
        if (media) {
          process.stdout.write(
            `Music files: ${media.filesFound} of ${result.stats.extractedCues} cues found · ${media.composersFilled} composers and ${media.iswcFilled} ISWC filled${media.ambiguous ? ` · ${media.ambiguous} left alone (files with the same name disagree)` : ""}\n`,
          );
        }
        for (const text of result.notes ?? []) process.stdout.write(`${printable(text)}\n`);
      } else {
        printJson(result.document);
        for (const text of result.notes ?? []) process.stderr.write(`Note: ${printable(text)}\n`);
      }
      return;
    }

    if (action === "watch") {
      rejectUnknownFlags(
        flags,
        ["format", "fps", "track", "title", "episode", "broadcaster", "air-date", "sequence", "media", "out", "once", "interval", "lang", "json"],
        asJson,
      );
      if (!target) fail("Missing folder path to watch for edits.", asJson);
      const outDirectory = requireStrFlag(flags, "out", asJson);
      if (!outDirectory) fail("Missing --out <folder>: the cue sheets are written there, never among the editor's files.", asJson);
      const rawInterval = requireStrFlag(flags, "interval", asJson);
      const intervalSeconds = Number(rawInterval ?? 60);
      if (!Number.isFinite(intervalSeconds) || intervalSeconds < 5) fail("Invalid --interval: 5 seconds or more.", asJson);
      const lang = validLangFlag(flags, "fr", asJson);
      const options = { ...cueExtractOptions(flags, asJson), directory: target, outDirectory, lang };

      const log = (outcome: CueWatchOutcome) => {
        if (asJson) {
          process.stdout.write(`${JSON.stringify(outcome)}\n`);
        } else if (outcome.status === "error") {
          process.stderr.write(`[error] ${printable(outcome.file)}: ${printable(outcome.error)}\n`);
        } else if (outcome.status === "no_music") {
          process.stdout.write(`[no music] ${printable(outcome.file)}\n`);
        } else {
          const note = outcome.status === "kept" ? " (your corrected cue sheet was kept: compare the two)" : "";
          process.stdout.write(
            `[ready] ${printable(outcome.file)}: ${outcome.cueCount} cues, ${outcome.missingComposers} without composer -> ${printable(outcome.writtenTo)}${note}\n`,
          );
          for (const text of outcome.notes) process.stdout.write(`  ${printable(text)}\n`);
        }
      };

      if (boolFlag(flags, "once")) {
        try {
          const outcomes = scanCueFolder(options, asJson ? undefined : log);
          if (asJson) printJson({ directory: target, outcomes });
          if (outcomes.some((outcome) => outcome.status === "error")) process.exitCode = 1;
        } catch (error) {
          fail(error instanceof Error ? error.message : String(error), asJson);
        }
        return;
      }
      if (!asJson) process.stdout.write(`Watching ${printable(target)} for edits... (Ctrl+C to stop)\n`);
      const handle = startCueFolderWatch(options, log, intervalSeconds * 1000);
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        process.on(signal, () => {
          handle.close();
          process.exit(0);
        });
      }
      return;
    }

    if (action === "validate") {
      rejectUnknownFlags(flags, ["json"], asJson);
      if (!target) fail("Missing cue sheet JSON file path.", asJson);
      const raw = readJsonFile(target, asJson);
      const parsed = cueSheetDocumentSchema.safeParse(raw);
      if (!parsed.success) fail(`Invalid cue sheet JSON: ${parsed.error.issues[0]?.message ?? "schema error"}`, asJson, 2);
      const validation = validateCueSheet(parsed.data);
      if (asJson) {
        printJson(validation);
      } else {
        process.stdout.write(
          `${validation.valid ? "VALID" : "INVALID"} · ${validation.cueCount} cues · ${formatCueDuration(validation.totalDurationSeconds)} · ISWC ${validation.iswcCoveragePercent}%\n`,
        );
        for (const err of validation.errors) {
          process.stdout.write(`  ERROR   ${err.code}${err.cueIndex !== undefined ? ` (cue #${err.cueIndex + 1})` : ""}\n`);
        }
        for (const warn of validation.warnings) {
          process.stdout.write(`  WARNING ${warn.code}${warn.cueIndex !== undefined ? ` (cue #${warn.cueIndex + 1})` : ""}\n`);
        }
      }
      if (!validation.valid) process.exit(2);
      return;
    }

    if (action === "export") {
      const format = requireStrFlag(flags, "format", asJson) ?? "csv";
      if (format !== "csv" && format !== "avr") fail(`Invalid --format "${format}". Expected: csv, avr.`, asJson);
      rejectUnknownFlags(flags, ["format", "out", "json", ...(format === "avr" ? AVR_FLAGS : ["lang"])], asJson);
      if (!target) fail("Missing cue sheet JSON file path.", asJson);
      const raw = readJsonFile(target, asJson);
      const parsed = cueSheetDocumentSchema.safeParse(raw);
      if (!parsed.success) fail(`Invalid cue sheet JSON: ${issueText(parsed.error)}`, asJson, 2);
      const validation = validateCueSheet(parsed.data);
      if (!validation.valid) {
        fail(`Cannot export invalid cue sheet: ${validation.errors.map((e) => e.code).join(", ")}`, asJson, 2);
      }
      if (format === "avr") {
        exportAvr(parsed.data, flags, asJson);
        return;
      }
      const lang = validLangFlag(flags, "fr", asJson);
      const csv = buildSocanCueSheetCsv(parsed.data, lang);
      const outPath = requireStrFlag(flags, "out", asJson);
      if (outPath) {
        writeOutFile(outPath, `\ufeff${csv}\r\n`, asJson);
        if (asJson) {
          printJson({ ok: true, writtenTo: outPath, cueCount: validation.cueCount, warnings: validation.warnings });
        } else {
          process.stdout.write(`Exported SOCAN CSV (${validation.cueCount} cues) -> ${outPath}\n`);
        }
      } else if (asJson) {
        printJson({ ok: true, csv, cueCount: validation.cueCount, warnings: validation.warnings });
      } else {
        process.stdout.write(`${csv}\n`);
      }
      return;
    }

    if (action === "submit") {
      rejectUnknownFlags(flags, ["key", "api-url", "json"], asJson);
      if (!target) fail("Missing cue sheet JSON file path.", asJson);
      const raw = readJsonFile(target, asJson);
      const parsed = cueSheetDocumentSchema.safeParse(raw);
      if (!parsed.success) fail(`Invalid cue sheet JSON: ${parsed.error.issues[0]?.message ?? "schema error"}`, asJson, 2);
      const validation = validateCueSheet(parsed.data);
      if (!validation.valid) {
        fail(`Cannot submit invalid cue sheet: ${validation.errors.map((e) => e.code).join(", ")}`, asJson, 2);
      }
      const creds = resolveCredentials({ apiKey: requireStrFlag(flags, "key", asJson), apiUrl: requireStrFlag(flags, "api-url", asJson) });
      if (!creds.apiKey) {
        fail("Missing API key. Set PALINDROM_API_KEY or run `palindrom auth login`.", asJson);
      }
      let res: Awaited<ReturnType<typeof submitCueSheet>>;
      try {
        res = await submitCueSheet(parsed.data, { apiKey: creds.apiKey, apiUrl: creds.apiUrl });
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error), asJson);
      }
      if (!res.ok) fail(formatHttpError(res.status, res.error), asJson);
      if (asJson) {
        printJson(res.data);
      } else {
        process.stdout.write(
          `${printable(`Sealed cue sheet ${res.data.sheetId} (${res.data.fingerprintCode}) · ${res.data.cueCount} cues`)}\nProof: ${printable(String(res.data.proofUrl))}\n`,
        );
      }
      return;
    }

    fail(`Unknown cue subcommand "${action ?? ""}".`, asJson);
  }

  if (domain === "venue" && action === "bar") {
    const unknown = Object.keys(flags).find((flag) => ![...BAR_FLAGS, "lang", "today", "out", "json"].includes(flag));
    // A misspelled option would leave a licence out of the total.
    if (unknown) fail(`Unknown option --${unknown}. Expected: ${BAR_FLAGS.map((flag) => `--${flag}`).join(", ")}.`, asJson);
    const lang = validLangFlag(flags, "en", asJson);
    const answered = BAR_FLAGS.some((flag) => flag in flags);
    if (!answered && !process.stdin.isTTY) {
      fail(`No terminal to ask questions in. Give the answers: ${BAR_FLAGS.map((flag) => `--${flag}`).join(", ")}.`, asJson);
    }
    let answers;
    try {
      answers = answered ? readBarFlags(flags) : await askInTerminal(lang);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error), asJson);
    }
    const today = validIsoDateFlag(flags, "today", asJson) ?? localIsoDate();
    const report = quoteBar(answers, { today, lang });
    const outPath = requireStrFlag(flags, "out", asJson);
    if (outPath) writeOutFile(outPath, `${JSON.stringify(report, null, 2)}\n`, asJson);
    if (asJson) {
      printJson({ ...report, writtenTo: outPath ?? null });
    } else {
      process.stdout.write(formatBarReport(report, lang));
    }
    return;
  }

  if (domain === "venue") {
    const event = flags.event ?? "concert";
    if (event !== "concert" && event !== "sports") fail('Invalid --event. Expected "concert" or "sports".', asJson);
    if (event === "sports" && action !== "parse") {
      fail("Sports events are only estimated: use `palindrom venue parse --event sports`. Nothing is sent to Palindrom.", asJson);
    }
    if (action === "parse") {
      rejectUnknownFlags(flags, ["taxes-included", "association-member", "today", "event", "out", "json"], asJson);
      if (!target) fail("Missing box-office CSV/TSV/XLSX file path.", asJson);
      if (event === "sports" && boolFlag(flags, "association-member")) {
        fail("--association-member is for concerts only.", asJson);
      }
      const today = validIsoDateFlag(flags, "today", asJson) ?? localIsoDate();
      let res: ReturnType<typeof parseBoxOfficeReportFile>;
      try {
        res = parseBoxOfficeReportFile(target, {
          today,
          taxesIncluded: boolFlag(flags, "taxes-included"),
          associationMember: boolFlag(flags, "association-member"),
        });
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error), asJson, 2);
      }
      if (!res.ok) fail(res.error, asJson, 2);
      const report = event === "sports" ? toSportsReport(res.report) : res.report;
      const outPath = requireStrFlag(flags, "out", asJson);
      if (outPath) {
        writeOutFile(outPath, `${JSON.stringify(report, null, 2)}\n`, asJson);
      }
      if (asJson) {
        printJson({ ...report, writtenTo: outPath ?? null });
      } else if (outPath) {
        process.stdout.write(
          `Parsed ${res.report.concerts.length} past ${event === "sports" ? "sports events" : "concerts"} (taxes: ${res.report.taxes}, est. total: $${report.estimates.combinedTotalBeforeTaxes.toFixed(2)} CAD) -> ${outPath}\n`,
        );
        if ("notices" in report) {
          for (const note of report.notices) process.stdout.write(`  Note: ${printable(note)}\n`);
        } else if ("notice" in report) {
          process.stdout.write(`  Note: ${printable(report.notice)}\n`);
        }
      } else {
        printJson(report);
      }
      return;
    }

    if (action === "submit") {
      rejectUnknownFlags(flags, ["key", "api-url", "json"], asJson);
      if (!target) fail("Missing parsed venue concerts JSON file path.", asJson);
      const raw = readJsonFile(target, asJson);
      const parsed = venueConcertsDocumentSchema.safeParse(raw);
      if (!parsed.success) fail(`Invalid concerts JSON: ${parsed.error.issues[0]?.message ?? "schema error"}`, asJson, 2);
      const creds = resolveCredentials({ apiKey: requireStrFlag(flags, "key", asJson), apiUrl: requireStrFlag(flags, "api-url", asJson) });
      if (!creds.apiKey) {
        fail("Missing API key. Set PALINDROM_API_KEY or run `palindrom auth login`.", asJson);
      }
      let res: Awaited<ReturnType<typeof submitVenueConcerts>>;
      try {
        res = await submitVenueConcerts(parsed.data.concerts, { apiKey: creds.apiKey, apiUrl: creds.apiUrl });
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error), asJson);
      }
      if (!res.ok) fail(formatHttpError(res.status, res.error), asJson);
      if (asJson) {
        printJson(res.data);
      } else {
        process.stdout.write(
          `Submitted concerts: ${res.data.added} added, ${res.data.skippedExisting} existing, ${res.data.skippedUpcoming} upcoming.\n`,
        );
      }
      return;
    }

    if (action === "watch") {
      rejectUnknownFlags(
        flags,
        ["submit", "once", "interval", "taxes-included", "association-member", "today", "key", "api-url", "event", "json"],
        asJson,
      );
      if (!target) fail("Missing folder path to watch for box-office reports (.csv, .tsv, .xlsx).", asJson);
      const shouldSubmit = boolFlag(flags, "submit");
      const once = boolFlag(flags, "once");
      const creds = resolveCredentials({ apiKey: requireStrFlag(flags, "key", asJson), apiUrl: requireStrFlag(flags, "api-url", asJson) });
      if (shouldSubmit && !creds.apiKey) {
        fail("Missing API key for --submit. Set PALINDROM_API_KEY or run `palindrom auth login`.", asJson);
      }

      const logOutcome = (outcome: WatchFileOutcome) => {
        if (asJson) {
          process.stdout.write(`${JSON.stringify(outcome)}\n`);
          return;
        }
        if (outcome.status === "error") {
          process.stderr.write(`[error] ${printable(outcome.file)}: ${printable(outcome.error)}\n`);
          return;
        }
        if (outcome.status === "submitted") {
          process.stdout.write(
            `[submitted] ${printable(outcome.file)}: ${outcome.submission?.added ?? 0} added, ${outcome.submission?.skippedExisting ?? 0} existing\n`,
          );
        } else if (outcome.status === "needs_tax_confirmation") {
          process.stdout.write(
            `[skipped] ${printable(outcome.file)}: column "${printable(outcome.report.amountColumn)}" has unknown tax inclusion. Re-run with --taxes-included if GST/QST are included.\n`,
          );
        } else if (outcome.status === "parsed") {
          process.stdout.write(
            `[parsed] ${printable(outcome.file)}: ${outcome.report.concerts.length} past concerts (est. $${outcome.report.estimates.combinedTotalBeforeTaxes.toFixed(2)} CAD)\n`,
          );
        } else {
          process.stdout.write(`[skipped] ${printable(outcome.file)}: no past concerts (${outcome.report.upcoming} upcoming)\n`);
        }
      };

      const rawInterval = requireStrFlag(flags, "interval", asJson);
      const intervalSeconds = Number(rawInterval ?? 60);
      if (!Number.isFinite(intervalSeconds) || intervalSeconds < 5) fail("Invalid --interval: 5 seconds or more.", asJson);

      const watchOpts = {
        directory: target,
        today: validIsoDateFlag(flags, "today", asJson) ?? undefined,
        taxesIncluded: boolFlag(flags, "taxes-included"),
        associationMember: boolFlag(flags, "association-member"),
        submit: shouldSubmit,
        apiKey: creds.apiKey,
        apiUrl: creds.apiUrl,
        pollMs: intervalSeconds * 1000,
        onOutcome: once ? undefined : logOutcome,
      };

      if (once) {
        let outcomes: WatchFileOutcome[];
        try {
          outcomes = await scanVenueFolderOnce(watchOpts);
        } catch (error) {
          fail(error instanceof Error ? error.message : String(error), asJson);
        }
        if (asJson) {
          printJson({ directory: target, outcomes });
        } else {
          for (const outcome of outcomes) logOutcome(outcome);
        }
        if (outcomes.some((outcome) => outcome.status === "error")) process.exitCode = 1;
        return;
      }

      if (!asJson) {
        process.stdout.write(`Watching ${printable(target)} for box-office reports (.csv, .tsv, .xlsx)... (Ctrl+C to stop)\n`);
      }
      const handle = startVenueFolderWatch(watchOpts);
      process.on("SIGINT", () => {
        handle.close();
        process.exit(0);
      });
      process.on("SIGTERM", () => {
        handle.close();
        process.exit(0);
      });
      return;
    }

    fail(`Unknown venue subcommand "${action ?? ""}".`, asJson);
  }

  fail(`Unknown command "${domain}". Run \`palindrom --help\`.`, asJson);
}

// Run when executed directly. npm starts the binary through a link named `palindrom`: compare real paths, not names.
const entryFile = process.argv[1];
let isMain = false;
if (entryFile) {
  try {
    isMain = realpathSync(entryFile) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    isMain = false;
  }
}
if (isMain) {
  void runCli(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Error: ${printable(message)}\n`);
    process.exit(1);
  });
}
