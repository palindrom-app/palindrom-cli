import { basename } from "node:path";
import { createInterface } from "node:readline";
import { detectProfileFromApiKey, resolveCredentials, submitCueSheet, submitVenueConcerts } from "../client.js";
import { extractCueSheet, type SupportedCueFormat } from "../cue/parsers.js";
import { buildSocanCueSheetCsv, validateCueSheet } from "../cue/validate.js";
import { readInputFile, writeAssistantCsv } from "../safety/files.js";
import { createTrackFilter } from "../safety/filter.js";
import { cueSheetDocumentSchema, type PalindromProfile, venueConcertsDocumentSchema } from "../types.js";
import { parseBoxOfficeReportFile } from "../venue/report.js";
import { VERSION } from "../version.js";

/*
 * Role-scoped local MCP server (JSON-RPC 2.0 over stdio).
 * - `--profile producer` (or `palindrom_producer_...` key) exposes ONLY AV cue sheet tools.
 * - `--profile venue` (or `palindrom_venue_...` key) exposes ONLY venue box-office tools.
 * A venue assistant never sees AV editing tools; a post-production assistant never sees box-office tools.
 */

const SERVER_INFO = { name: "palindrom-cli", version: VERSION };
const PROTOCOL_VERSION = "2024-11-05";

export type McpToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

const PRODUCER_TOOLS: readonly McpToolDef[] = [
  {
    name: "palindrom_cue_extract",
    description:
      "Deterministically extracts music cues (exact timecodes and durations) from a local Pro Tools Session Info .txt, CMX 3600 .edl, FCPXML/Premiere .xml, or DaVinci Resolve/Reaper .csv file. Runs 100% locally; no media files ever leave the workstation.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Absolute or relative path to the local NLE/DAW export file." },
        format: { type: "string", enum: ["auto", "protools", "edl", "fcpxml", "csv"] },
        fps: { type: "number", description: "Frame rate for SMPTE timecode duration math (default: 24)." },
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
    description:
      "Parses a local box-office CSV/TSV/XLSX report (Tuxedo, Le Point de Vente, Ticketpro, Eventbrite, Zeffy) entirely in memory, stripping all ticket buyer PII and estimating SOCAN Tariff 4.A + Ré:Sonne fees.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Path to the local box-office CSV, TSV, or XLSX file." },
        today: { type: "string", description: "Reference date YYYY-MM-DD (defaults to today)." },
        taxesIncluded: {
          type: "boolean",
          description: "Set true ONLY if the venue confirmed receipts include Québec GST/QST (14.975%).",
        },
        associationMember: {
          type: "boolean",
          description: "Set true if the venue is a CAPACOA, PACT, or RIDEAU member (exempt from per-concert $15 Ré:Sonne fee).",
        },
      },
      required: ["filePath"],
    },
  },
  {
    name: "palindrom_venue_submit",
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
              amountBeforeTaxes: { type: "number" },
              isFree: { type: "boolean" },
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

export async function callMcpTool(
  profile: PalindromProfile,
  name: string,
  args: Record<string, unknown>,
  options?: { apiKey?: string; apiUrl?: string; fetchImpl?: typeof fetch },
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
    const content = readInputFile(filePath).toString("utf8");
    const trackFilter = typeof args.trackRegex === "string" && args.trackRegex.trim() ? createTrackFilter(args.trackRegex) : null;
    const result = extractCueSheet(content, {
      format: (args.format as SupportedCueFormat | undefined) ?? "auto",
      filename: basename(filePath),
      fps: typeof args.fps === "number" ? args.fps : 24,
      trackFilter,
      productionTitle: typeof args.productionTitle === "string" ? args.productionTitle : undefined,
      episodeTitle: typeof args.episodeTitle === "string" ? args.episodeTitle : null,
      broadcaster: typeof args.broadcaster === "string" ? args.broadcaster : null,
      airDate: typeof args.airDate === "string" ? args.airDate : null,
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
    const lang = args.lang === "en" ? "en" : "fr";
    const csv = buildSocanCueSheetCsv(parsed.data, lang);
    if (typeof args.outputPath === "string" && args.outputPath.trim()) {
      const writtenTo = writeAssistantCsv(args.outputPath, csv);
      return { data: { writtenTo, cueCount: parsed.data.cues.length, warnings: validation.warnings } };
    }
    return { data: { csv, cueCount: parsed.data.cues.length, warnings: validation.warnings } };
  }

  if (name === "palindrom_cue_submit") {
    const parsed = cueSheetDocumentSchema.safeParse(args.document);
    if (!parsed.success) {
      return { isError: true, data: { error: "Invalid cue sheet document schema.", issues: parsed.error.issues } };
    }
    const creds = resolveCredentials(options);
    if (!creds.apiKey) {
      return { isError: true, data: { error: "Missing PALINDROM_API_KEY (palindrom_producer_...)." } };
    }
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
    const today = typeof args.today === "string" ? args.today : new Date().toISOString().slice(0, 10);
    const res = parseBoxOfficeReportFile(filePath, {
      today,
      taxesIncluded: Boolean(args.taxesIncluded),
      associationMember: Boolean(args.associationMember),
    });
    return res.ok ? { data: res.report } : { isError: true, data: { error: res.error } };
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
  options?: { apiKey?: string; apiUrl?: string; fetchImpl?: typeof fetch },
): Promise<Record<string, unknown> | null> {
  if (!rawMessage || typeof rawMessage !== "object") {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  }
  const msg = rawMessage as { id?: unknown; method?: unknown; params?: unknown };
  const id = msg.id ?? null;
  const method = typeof msg.method === "string" ? msg.method : "";

  // Notifications carry no `id` and expect no response.
  if (msg.id === undefined && method.startsWith("notifications/")) {
    return null;
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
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

/** Starts the stdio MCP loop (newline-delimited JSON-RPC 2.0). */
export function startMcpStdioServer(explicitProfile?: PalindromProfile): void {
  const creds = resolveCredentials();
  const profile = explicitProfile ?? detectProfileFromApiKey(creds.apiKey);
  if (!profile) {
    process.stderr.write(
      "Error: specify --profile producer or --profile venue (or set PALINDROM_API_KEY with palindrom_producer_... or palindrom_venue_...).\n",
    );
    process.exit(1);
  }

  const rl = createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
      return;
    }
    void handleJsonRpcMessage(profile, parsed).then((reply) => {
      if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
    });
  });
}
