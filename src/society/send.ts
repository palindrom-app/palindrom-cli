import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { listMembers, sendPart, type SendResult, type SocietyApi, type SocietyMember } from "./client.js";
import { trustedMembers } from "./trust.js";
import { readTable, splitByMember, type SplitReport } from "./split.js";

const FILE = /\.(csv|tsv|txt|xlsx)$/i;
/** A file still being written keeps changing: it waits for the next pass. */
const SETTLE_MS = 5_000;

export type MemberOutcome = { memberNumber: string; lines: number; result: SendResult | "ready" | "failed"; error?: string };
export type FileOutcome = Omit<SplitReport, "parts"> & {
  members: MemberOutcome[];
  /** Approved on the server only: nothing is sent to them. */
  unconfirmed: Array<{ id: string; memberNumber: string }>;
};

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
 * intervals instead of listening to it: network drives send no event. The server ignores what it already has.
 */
export function folderSender(api: SocietyApi, directory: string, memberColumn: string, now: () => number = Date.now) {
  const done = new Map<string, string>();
  return async (): Promise<FolderOutcome[]> => {
    const { members } = await listMembers(api);
    const trusted = trustedMembers();
    const approved = members.flatMap((member) => (member.status === "approved" ? [`${member.id}:${trusted(member)}`] : [])).sort().join();
    const outcomes: FolderOutcome[] = [];
    for (const file of readdirSync(directory).sort()) {
      if (file.startsWith(".") || file.startsWith("~$") || !FILE.test(file)) continue;
      const path = join(directory, file);
      try {
        const stats = statSync(path);
        if (!stats.isFile() || now() - stats.mtimeMs < SETTLE_MS) continue;
        const state = `${stats.size}:${stats.mtimeMs}:${approved}`;
        if (done.get(file) === state) continue;
        const outcome = await processFile(api, path, { memberColumn, send: true, members, trusted });
        outcomes.push(outcome);
        // A failed send is tried again at the next pass.
        if (outcome.members.every((member) => member.result !== "failed")) done.set(file, state);
      } catch (error) {
        outcomes.push({ file, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return outcomes;
  };
}
