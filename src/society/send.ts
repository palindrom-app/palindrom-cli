import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { configPath } from "../client.js";
import { listMembers, sendPart, type SendResult, type SocietyApi, type SocietyMember } from "./client.js";
import { trustedMembers } from "./trust.js";
import { readTable, splitByMember, type SplitReport } from "./split.js";

const FILE = /\.(csv|tsv|txt|xlsx)$/i;
/** A file still being written keeps changing: it waits for the next pass. */
const SETTLE_MS = 5_000;
const MAX_STATE_ENTRIES = 5_000;

export type MemberOutcome = { memberNumber: string; lines: number; result: SendResult | "ready" | "failed"; error?: string };
export type FileOutcome = Omit<SplitReport, "parts"> & {
  members: MemberOutcome[];
  /** Approved on the server only: nothing is sent to them. */
  unconfirmed: Array<{ id: string; memberNumber: string }>;
};

export function societyWatchStatePath(): string {
  return join(dirname(configPath()), "society-watch-state.json");
}

function readWatchState(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeWatchState(path: string, state: Record<string, string>): void {
  const entries = Object.entries(state);
  const pruned = entries.length > MAX_STATE_ENTRIES ? Object.fromEntries(entries.slice(-MAX_STATE_ENTRIES)) : state;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(pruned, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // Ignore on platforms where chmod is unsupported.
  }
  renameSync(tmp, path);
}

function canonicalDir(path: string): string {
  const resolved = resolve(path);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** Splits one file, and sends each part when `send` is true. One failure does not stop the others. */
export async function processFile(
  api: SocietyApi,
  path: string,
  options: { memberColumn: string; send: boolean; members: readonly SocietyMember[]; trusted: (member: SocietyMember) => boolean },
): Promise<FileOutcome> {
  const approved = options.members.filter((member) => member.status === "approved");
  const { parts, ...report } = splitByMember(
    path,
    readTable(path),
    options.memberColumn,
    approved.filter(options.trusted),
  );
  const members: MemberOutcome[] = [];
  for (const part of parts) {
    const outcome = { memberNumber: part.memberNumber, lines: part.lines };
    if (!options.send) {
      members.push({ ...outcome, result: "ready" });
      continue;
    }
    try {
      members.push({ ...outcome, result: await sendPart(api, part) });
    } catch (error) {
      members.push({ ...outcome, result: "failed", error: error instanceof Error ? error.message : String(error) });
    }
  }
  const unconfirmed = approved.filter((member) => !options.trusted(member)).map(({ id, memberNumber }) => ({ id, memberNumber }));
  return { ...report, members, unconfirmed };
}

export type FolderOutcome = FileOutcome | { file: string; error: string };

/**
 * Sends every file of a folder that is new, that changed, or that a newly confirmed member may be in. Reads the folder at
 * intervals instead of listening to it: network drives send no event. State is persisted in Palindrom's config directory
 * (never in the watched distribution folder) so `--once` cron runs skip already-sent files while still retrying failures
 * and re-sending for newly approved members.
 */
export function folderSender(
  api: SocietyApi,
  directory: string,
  memberColumn: string,
  now: () => number = Date.now,
  options: { statePath?: string | null } = {},
) {
  const memDone = new Map<string, string>();
  const resolvedStatePath = options.statePath === undefined ? societyWatchStatePath() : options.statePath;
  return async (): Promise<FolderOutcome[]> => {
    const { members } = await listMembers(api);
    const trusted = trustedMembers();
    const approved = members.flatMap((member) => (member.status === "approved" ? [`${member.id}:${trusted(member)}`] : [])).sort().join();
    const dirKey = `${canonicalDir(directory)}|${memberColumn.trim().toLowerCase()}`;
    const persisted = resolvedStatePath ? readWatchState(resolvedStatePath) : null;
    const outcomes: FolderOutcome[] = [];
    let dirty = false;
    for (const file of readdirSync(directory).sort()) {
      if (file.startsWith(".") || file.startsWith("~$") || !FILE.test(file)) continue;
      const path = join(directory, file);
      const entryKey = `${dirKey}|${file}`;
      try {
        const stats = statSync(path);
        const ageMs = now() - stats.mtimeMs;
        // Skip freshly modified local files while they finish writing, without stalling forever on clock-skewed network drives.
        if (!stats.isFile() || (ageMs >= 0 && ageMs < SETTLE_MS)) continue;
        const state = `${stats.size}:${Math.trunc(stats.mtimeMs)}:${approved}`;
        const known = persisted?.[entryKey] ?? memDone.get(entryKey);
        if (known === state) continue;
        const outcome = await processFile(api, path, { memberColumn, send: true, members, trusted });
        outcomes.push(outcome);
        // A failed send is tried again at the next pass.
        if (outcome.members.every((member) => member.result !== "failed")) {
          memDone.set(entryKey, state);
          if (persisted) {
            delete persisted[entryKey];
            persisted[entryKey] = state;
            dirty = true;
          }
        }
      } catch (error) {
        outcomes.push({ file, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (dirty && resolvedStatePath && persisted) {
      try {
        writeWatchState(resolvedStatePath, persisted);
      } catch {
        // Non-fatal: server deduplicates already-received statements on the next pass.
      }
    }
    return outcomes;
  };
}
