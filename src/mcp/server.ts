import { resolveCredentials, submitCueSheet, submitVenueConcerts } from "../client.js";
import { extractCueFile } from "../cue/file.js";
import { SUPPORTED_CUE_FORMATS, type SupportedCueFormat } from "../cue/parsers.js";
import { formatCueDuration, parseIsoDate } from "../cue/normalize.js";
import { buildSocanCueSheetCsv, validateCueSheet } from "../cue/validate.js";
import { writeAssistantCsv } from "../safety/files.js";
import { createTrackFilter } from "../safety/filter.js";
import { localIsoDate, printable } from "../safety/text.js";
import { cueSheetDocumentSchema, type PalindromProfile, venueConcertsDocumentSchema } from "../types.js";
import { quoteBar, readBarFlags } from "../venue/bar.js";
import { parseBoxOfficeReportFile } from "../venue/report.js";
import { toSportsReport } from "../venue/sports.js";
import { VERSION } from "../version.js";

/*
 * Role-scoped local MCP server (JSON-RPC 2.0 over stdio).
 * - `--profile producer` (or `palindrom_producer_...` key) exposes ONLY AV cue sheet tools.
 * - `--profile venue` (or `palindrom_venue_...` key) exposes ONLY venue box-office tools.
 * A venue assistant never sees AV editing tools; a post-production assistant never sees box-office tools.
 */

const SERVER_INFO = { name: "palindrom-cli", version: VERSION };
/** Newest last: a client gets the newest one it can know. Asking the person a question (elicitation) needs 2025-06-18. */
const PROTOCOL_VERSIONS = ["2024-11-05", "2025-06-18", "2025-11-25"];

export type McpOptions = {
  apiKey?: string;
  apiUrl?: string;
  fetchImpl?: typeof fetch;
  /** Asks the PERSON, not the assistant. Missing when their client cannot. */
  confirm?: (message: string) => Promise<boolean>;
};

export type McpToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Lets the client warn the person before a tool that sends something. */
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
};

const MCP_CUE_INPUT_EXT = /\.(?:prproj|pt[xfs]|txt|edl|fcpxml|xml|csv|tsv)$/i;
const MCP_VENUE_INPUT_EXT = /\.(?:csv|tsv|txt|xlsx)$/i;

const LOCAL_READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const LOCAL_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const SENDS_DATA = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

const PRODUCER_TOOLS: readonly McpToolDef[] = [
  {
    name: "palindrom_cue_extract",
    annotations: LOCAL_READ,
    description:
      "Deterministically extracts music cues (exact timecodes and durations) from a local Premiere Pro project (.prproj, no export needed; also reads the tags of its music files), Pro Tools session (.ptx, Pro Tools 10 or later: tell the user what `notes` says) or Session Info .txt, CMX 3600 .edl, FCPXML/Premiere .xml, or DaVinci Resolve/Reaper .csv file. Runs 100% locally; no media files ever leave the workstation.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Absolute or relative path to the local NLE/DAW export file." },
        format: { type: "string", enum: ["auto", "protools", "edl", "fcpxml", "csv"] },
        fps: { type: "number", description: "Frame rate for SMPTE timecode duration math (default: 24)." },
        sequence: { type: "string", description: "Premiere Pro only: name of the sequence to read, when the project holds several. Ask the user, never guess." },
        mediaFolder: { type: "string", description: "Optional local folder holding the project's music files to read embedded tags (never uploaded)." },
        trackRegex: { type: "string", description: "Optional regex to keep only specific tracks (e.g. 'MX|Music')." },
        productionTitle: { type: "string" },
        episodeTitle: { type: "string" },
        broadcaster: { type: "string" },
        airDate: { type: "string", description: "YYYY-MM-DD" },
      },
      required: ["filePath"],
    },
  },
  {
    name: "palindrom_cue_validate",
    annotations: LOCAL_READ,
    description:
      "Validates a cue sheet JSON object against SOCAN / CISAC structural rules and reports exact errors, missing composers, and missing ISWCs.",
    inputSchema: {
      type: "object",
      properties: {
        document: { type: "object", description: "CueSheetDocument JSON object." },
      },
      required: ["document"],
    },
  },
  {
    name: "palindrom_cue_export_csv",
    annotations: LOCAL_WRITE,
    description:
      "Generates a SOCAN / RapidCue ready CSV cue sheet 100% offline. Optionally writes it to outputPath on disk.",
    inputSchema: {
      type: "object",
      properties: {
        document: { type: "object", description: "Validated CueSheetDocument JSON object." },
        lang: { type: "string", enum: ["fr", "en"] },
        outputPath: { type: "string", description: "Optional path of a NEW .csv file, inside the home folder (or PALINDROM_OUTPUT_DIR). Never replaces an existing file." },
      },
      required: ["document"],
    },
  },
  {
    name: "palindrom_cue_submit",
    annotations: SENDS_DATA,
    description:
      "Submits a human-approved cue sheet JSON to Palindrom (`POST /api/producers/cue-sheets`) for Ed25519 cryptographic sealing and opt-in publisher sharing. Requires a `palindrom_producer_...` API key.",
    inputSchema: {
      type: "object",
      properties: {
        document: { type: "object", description: "Human-approved CueSheetDocument JSON object." },
      },
      required: ["document"],
    },
  },
];

const VENUE_TOOLS: readonly McpToolDef[] = [
  {
    name: "palindrom_venue_parse_report",
    annotations: LOCAL_READ,
    description:
      "Parses a local box-office CSV/TSV/XLSX report (Tuxedo, Le Point de Vente, Ticketpro, Eventbrite, Zeffy) entirely in memory, stripping all ticket buyer PII and estimating SOCAN Tariff 4.A + Ré:Sonne fees.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Path to the local box-office CSV, TSV, or XLSX file." },
        today: { type: "string", description: "Reference date YYYY-MM-DD (defaults to today)." },
        event: {
          type: "string",
          enum: ["concert", "sports"],
          description: "Event type (default: 'concert'). Sports events use SOCAN Tariff 9 + Ré:Sonne (quarterly) and are never submitted to Palindrom.",
        },
        taxesIncluded: {
          type: "boolean",
          description: "Set true ONLY if the venue confirmed receipts include Québec GST/QST (14.975%).",
        },
        associationMember: {
          type: "boolean",
          description: "Set true if the venue is a CAPACOA, PACT, or RIDEAU member (exempt from per-concert $15 Ré:Sonne fee; concerts only).",
        },
      },
      required: ["filePath"],
    },
  },
  {
    name: "palindrom_venue_bar",
    annotations: LOCAL_READ,
    description:
      "Estimates annual SOCAN + Ré:Sonne music licences for a bar or club (dancing, karaoke, live musicians, background music) 100% locally. Sends nothing to Palindrom.",
    inputSchema: {
      type: "object",
      properties: {
        openDays: { type: "number", description: "Days a week the venue is open (1 to 7). Required for danceCapacity or area." },
        months: { type: "number", description: "Months a year the venue is open (1 to 12). Required for danceCapacity or area." },
        danceCapacity: { type: "number", description: "Legal capacity of the room where dancing to recorded music / DJ takes place (0 if none)." },
        karaokeDays: { type: "number", description: "Days of karaoke per week (0 to 7, cannot exceed openDays)." },
        performerFees: { type: "number", description: "Annual fees paid to live musicians in CAD (0 if none)." },
        area: { type: "number", description: "Area in square metres with background music (0 if none or supplier pays)." },
        lang: { type: "string", enum: ["fr", "en"] },
        today: { type: "string", description: "Reference date YYYY-MM-DD (defaults to today)." },
      },
    },
  },
  {
    name: "palindrom_venue_submit",
    annotations: SENDS_DATA,
    description:
      "Submits non-PII, human-approved past concerts to Palindrom (`POST /api/venues/ticketing`). Requires a `palindrom_venue_...` API key.",
    inputSchema: {
      type: "object",
      properties: {
        concerts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              artist: { type: "string" },
              performedOn: { type: "string" },
              startTime: { type: "string" },
              amountBeforeTaxes: { type: ["number", "null"] },
              isFree: { type: "boolean" },
              promoter: { type: ["string", "null"] },
            },
            required: ["artist", "performedOn"],
          },
        },
      },
      required: ["concerts"],
    },
  },
];

export function listToolsForProfile(profile: PalindromProfile): readonly McpToolDef[] {
  return profile === "producer" ? PRODUCER_TOOLS : VENUE_TOOLS;
}

const PREVIEW_LINES = 15;
function preview(lines: readonly string[]): string[] {
  const shown = lines.slice(0, PREVIEW_LINES).map((line) => `- ${line}`);
  return lines.length > PREVIEW_LINES ? [...shown, `… and ${lines.length - PREVIEW_LINES} more`] : shown;
}

/**
 * Nothing leaves before a person agrees: the assistant may have been misled by text hidden in a file. Returns the refusal,
 * or null to go on. PALINDROM_MCP_SUBMIT=allow, set by the person in their client's settings, skips the question.
 */
async function askPerson(options: McpOptions | undefined, lines: readonly string[]): Promise<{ isError: true; data: unknown } | null> {
  if (process.env.PALINDROM_MCP_SUBMIT?.trim() === "allow") return null;
  if (!options?.confirm) {
    return {
      isError: true,
      data: {
        error:
          "Nothing was sent. This client cannot ask the user to approve a submission. Save the document as JSON and tell the user to run `palindrom cue submit <file>` or `palindrom venue submit <file>` themselves. Do not run it for them.",
      },
    };
  }
  if (await options.confirm(lines.map(printable).join("\n"))) return null;
  return { isError: true, data: { error: "Nothing was sent: the user did not approve." } };
}

export async function callMcpTool(
  profile: PalindromProfile,
  name: string,
  args: Record<string, unknown>,
  options?: McpOptions,
): Promise<{ isError?: boolean; data: unknown }> {
  const allowed = listToolsForProfile(profile).some((t) => t.name === name);
  if (!allowed) {
    return {
      isError: true,
      data: { error: `Tool "${name}" is not available for profile "${profile}".` },
    };
  }

  if (name === "palindrom_cue_extract") {
    const filePath = typeof args.filePath === "string" ? args.filePath : "";
    if (!filePath) return { isError: true, data: { error: "filePath is required." } };
    if (!MCP_CUE_INPUT_EXT.test(filePath)) {
      return {
        isError: true,
        data: { error: "Unsupported file extension for cue extraction. Expected .prproj, .ptx, .txt, .edl, .fcpxml, .xml, .csv, or .tsv." },
      };
    }
    let fps: number | undefined;
    if (args.fps !== undefined) {
      if (typeof args.fps !== "number" || !Number.isFinite(args.fps) || args.fps <= 0) {
        return { isError: true, data: { error: "fps must be a positive number." } };
      }
      fps = args.fps;
    }
    let airDate: string | null = null;
    if (args.airDate !== undefined && args.airDate !== null && args.airDate !== "") {
      airDate = typeof args.airDate === "string" ? parseIsoDate(args.airDate) : null;
      if (!airDate) return { isError: true, data: { error: `Invalid airDate "${String(args.airDate)}". Expected YYYY-MM-DD.` } };
    }
    const format = args.format === undefined ? "auto" : args.format;
    if (typeof format !== "string" || !SUPPORTED_CUE_FORMATS.includes(format as SupportedCueFormat)) {
      return { isError: true, data: { error: `Invalid format "${String(format)}". Expected: ${SUPPORTED_CUE_FORMATS.join(", ")}.` } };
    }
    const trackFilter = typeof args.trackRegex === "string" && args.trackRegex.trim() ? createTrackFilter(args.trackRegex) : null;
    const result = extractCueFile(filePath, {
      format: format as SupportedCueFormat,
      sequence: typeof args.sequence === "string" && args.sequence.trim() ? args.sequence : undefined,
      mediaFolder: typeof args.mediaFolder === "string" && args.mediaFolder.trim() ? args.mediaFolder : undefined,
      fps,
      trackFilter,
      productionTitle: typeof args.productionTitle === "string" ? args.productionTitle : undefined,
      episodeTitle: typeof args.episodeTitle === "string" ? args.episodeTitle : null,
      broadcaster: typeof args.broadcaster === "string" ? args.broadcaster : null,
      airDate,
    });
    return { data: result };
  }

  if (name === "palindrom_cue_validate") {
    const parsed = cueSheetDocumentSchema.safeParse(args.document);
    if (!parsed.success) {
      return { isError: true, data: { error: "Invalid cue sheet document schema.", issues: parsed.error.issues } };
    }
    return { data: validateCueSheet(parsed.data) };
  }

  if (name === "palindrom_cue_export_csv") {
    const parsed = cueSheetDocumentSchema.safeParse(args.document);
    if (!parsed.success) {
      return { isError: true, data: { error: "Invalid cue sheet document schema.", issues: parsed.error.issues } };
    }
    const validation = validateCueSheet(parsed.data);
    if (!validation.valid) {
      return { isError: true, data: { error: "Cue sheet has blocking validation errors.", validation } };
    }
    if (args.lang !== undefined && args.lang !== "fr" && args.lang !== "en") {
      return { isError: true, data: { error: `Invalid lang "${String(args.lang)}". Expected "fr" or "en".` } };
    }
    const lang = args.lang === "en" ? "en" : "fr";
    const csv = buildSocanCueSheetCsv(parsed.data, lang);
    if (typeof args.outputPath === "string" && args.outputPath.trim()) {
      const writtenTo = writeAssistantCsv(args.outputPath, `\ufeff${csv}\r\n`);
      return { data: { writtenTo, cueCount: parsed.data.cues.length, warnings: validation.warnings } };
    }
    return { data: { csv, cueCount: parsed.data.cues.length, warnings: validation.warnings } };
  }

  if (name === "palindrom_cue_submit") {
    const parsed = cueSheetDocumentSchema.safeParse(args.document);
    if (!parsed.success) {
      return { isError: true, data: { error: "Invalid cue sheet document schema.", issues: parsed.error.issues } };
    }
    const validation = validateCueSheet(parsed.data);
    if (!validation.valid) {
      return { isError: true, data: { error: "Cue sheet has blocking validation errors.", validation } };
    }
    const creds = resolveCredentials(options);
    if (!creds.apiKey) {
      return { isError: true, data: { error: "Missing PALINDROM_API_KEY (palindrom_producer_...)." } };
    }
    const refusal = await askPerson(options, [
      `Submit and seal this cue sheet on ${creds.apiUrl}?`,
      `Production: ${parsed.data.productionTitle || "(no title)"}`,
      `${parsed.data.cues.length} cues, ${formatCueDuration(parsed.data.cues.reduce((sum, cue) => sum + cue.durationSeconds, 0))}`,
      ...preview(parsed.data.cues.map((cue) => `${cue.cueTitle} (${formatCueDuration(cue.durationSeconds)})${cue.composer ? `, ${cue.composer}` : ""}`)),
    ]);
    if (refusal) return refusal;
    const res = await submitCueSheet(parsed.data, {
      apiKey: creds.apiKey,
      apiUrl: creds.apiUrl,
      fetchImpl: options?.fetchImpl,
    });
    return res.ok ? { data: res.data } : { isError: true, data: { status: res.status, error: res.error } };
  }

  if (name === "palindrom_venue_parse_report") {
    const filePath = typeof args.filePath === "string" ? args.filePath : "";
    if (!filePath) return { isError: true, data: { error: "filePath is required." } };
    if (!MCP_VENUE_INPUT_EXT.test(filePath)) {
      return { isError: true, data: { error: "Unsupported file extension for box-office report. Expected .csv, .tsv, .txt, or .xlsx." } };
    }
    let today = localIsoDate();
    if (args.today !== undefined) {
      const parsedToday = typeof args.today === "string" ? parseIsoDate(args.today) : null;
      if (!parsedToday) return { isError: true, data: { error: `Invalid today date "${String(args.today)}". Expected YYYY-MM-DD.` } };
      today = parsedToday;
    }
    const event = args.event === undefined ? "concert" : args.event;
    if (event !== "concert" && event !== "sports") {
      return { isError: true, data: { error: `Invalid event "${String(event)}". Expected "concert" or "sports".` } };
    }
    if (args.taxesIncluded !== undefined && typeof args.taxesIncluded !== "boolean") {
      return { isError: true, data: { error: "taxesIncluded must be a boolean." } };
    }
    if (args.associationMember !== undefined && typeof args.associationMember !== "boolean") {
      return { isError: true, data: { error: "associationMember must be a boolean." } };
    }
    const taxesIncluded = args.taxesIncluded === true;
    const associationMember = args.associationMember === true;
    if (event === "sports" && associationMember) {
      return { isError: true, data: { error: "associationMember is for concerts only." } };
    }
    const res = parseBoxOfficeReportFile(filePath, {
      today,
      taxesIncluded,
      associationMember,
    });
    if (!res.ok) return { isError: true, data: { error: res.error } };
    return { data: event === "sports" ? toSportsReport(res.report) : res.report };
  }

  if (name === "palindrom_venue_bar") {
    let today = localIsoDate();
    if (args.today !== undefined) {
      const parsedToday = typeof args.today === "string" ? parseIsoDate(args.today) : null;
      if (!parsedToday) return { isError: true, data: { error: `Invalid today date "${String(args.today)}". Expected YYYY-MM-DD.` } };
      today = parsedToday;
    }
    if (args.lang !== undefined && args.lang !== "fr" && args.lang !== "en") {
      return { isError: true, data: { error: `Invalid lang "${String(args.lang)}". Expected "fr" or "en".` } };
    }
    const lang = args.lang === "fr" ? "fr" : "en";
    const map: Array<[string, string]> = [
      ["openDays", "open-days"],
      ["months", "months"],
      ["danceCapacity", "dance-capacity"],
      ["karaokeDays", "karaoke-days"],
      ["performerFees", "performer-fees"],
      ["area", "area"],
    ];
    const barFlags: Record<string, string | boolean> = {};
    for (const [prop, flag] of map) {
      const val = args[prop];
      if (val === undefined) continue;
      if (typeof val !== "number" || !Number.isFinite(val)) {
        return { isError: true, data: { error: `${prop} must be a finite number.` } };
      }
      barFlags[flag] = String(val);
    }
    try {
      const answers = readBarFlags(barFlags);
      return { data: quoteBar(answers, { today, lang }) };
    } catch (error) {
      return { isError: true, data: { error: error instanceof Error ? error.message : String(error) } };
    }
  }

  if (name === "palindrom_venue_submit") {
    const parsed = venueConcertsDocumentSchema.safeParse({ concerts: args.concerts });
    if (!parsed.success) {
      return { isError: true, data: { error: "Invalid concerts payload.", issues: parsed.error.issues } };
    }
    const creds = resolveCredentials(options);
    if (!creds.apiKey) {
      return { isError: true, data: { error: "Missing PALINDROM_API_KEY (palindrom_venue_...)." } };
    }
    const refusal = await askPerson(options, [
      `Send these ${parsed.data.concerts.length} concerts to ${creds.apiUrl}?`,
      ...preview(
        parsed.data.concerts.map((concert) => {
          const amount = concert.isFree
            ? concert.amountBeforeTaxes
              ? `free (amountBeforeTaxes: $${concert.amountBeforeTaxes})`
              : "free"
            : `$${concert.amountBeforeTaxes ?? "unknown"} before taxes`;
          return `${concert.performedOn} ${concert.artist}: ${amount}`;
        }),
      ),
    ]);
    if (refusal) return refusal;
    const res = await submitVenueConcerts(parsed.data.concerts, {
      apiKey: creds.apiKey,
      apiUrl: creds.apiUrl,
      fetchImpl: options?.fetchImpl,
    });
    return res.ok ? { data: res.data } : { isError: true, data: { status: res.status, error: res.error } };
  }

  return { isError: true, data: { error: `Unknown tool "${name}".` } };
}

export async function handleJsonRpcMessage(
  profile: PalindromProfile,
  rawMessage: unknown,
  options?: McpOptions,
): Promise<Record<string, unknown> | null> {
  if (!rawMessage || typeof rawMessage !== "object" || Array.isArray(rawMessage)) {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  }
  const msg = rawMessage as { id?: unknown; method?: unknown; params?: unknown };
  const id = msg.id ?? null;
  const method = typeof msg.method === "string" ? msg.method : "";

  // Notifications carry no `id` and expect no response (JSON-RPC 2.0).
  if (msg.id === undefined && method) {
    return null;
  }

  if (method === "initialize") {
    const wanted = (msg.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
    const protocolVersion =
      typeof wanted === "string"
        ? (PROTOCOL_VERSIONS.findLast((version) => version <= wanted) ?? PROTOCOL_VERSIONS[0])
        : PROTOCOL_VERSIONS[0];
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: listToolsForProfile(profile) },
    };
  }

  if (method === "tools/call") {
    const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as {
      name?: unknown;
      arguments?: unknown;
    };
    const toolName = typeof params.name === "string" ? params.name : "";
    const toolArgs =
      params.arguments && typeof params.arguments === "object" ? (params.arguments as Record<string, unknown>) : {};
    try {
      const outcome = await callMcpTool(profile, toolName, toolArgs, options);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(outcome.data, null, 2) }],
          isError: Boolean(outcome.isError),
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Tool execution failed.";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ error: message }) }],
          isError: true,
        },
      };
    }
  }

  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
}
