import { resolveCredentials, SOCIETY_KEY_PREFIX } from "../client.js";
import { decideMember, listMembers, type SocietyApi } from "./client.js";
import { folderSender, processFile, type FileOutcome, type FolderOutcome } from "./send.js";

type Flags = Record<string, string | boolean>;
const text = (flags: Flags, key: string) => (typeof flags[key] === "string" ? (flags[key] as string) : undefined);
const print = (line: string) => process.stdout.write(`${line}\n`);

const RESULT = {
  ready: "ready to send",
  added: "added",
  to_confirm: "received, the member must confirm the format once",
  already_received: "already received",
  failed: "FAILED",
} as const;

function printOutcome(outcome: FolderOutcome): void {
  if ("error" in outcome) {
    print(`${outcome.file}: ERROR ${outcome.error}`);
    return;
  }
  print(`${outcome.file}: ${outcome.lines} lines`);
  print(`  ${outcome.linesKept} lines of other members stay on this computer`);
  if (outcome.linesWithoutMember > 0) print(`  ${outcome.linesWithoutMember} lines have no member number: to check, never sent`);
  if (outcome.absent.length > 0) print(`  Confirmed members not in this file: ${outcome.absent.join(", ")}`);
  for (const member of outcome.members) {
    print(`  ${member.memberNumber}: ${member.lines} lines, ${RESULT[member.result]}${member.error ? ` (${member.error})` : ""}`);
  }
}

const hasFailed = (outcome: FolderOutcome) => "error" in outcome || outcome.members.some((member) => member.result === "failed");

/** `palindrom society …`. Throws on a wrong use; returns the exit code. */
export async function runSociety(action: string | undefined, target: string | undefined, flags: Flags): Promise<number> {
  const asJson = flags.json === true || flags.json === "true";
  const { apiKey, apiUrl } = resolveCredentials({ apiKey: text(flags, "key"), apiUrl: text(flags, "api-url") });
  if (!apiKey) throw new Error(`Missing API key. Run \`palindrom auth login --key ${SOCIETY_KEY_PREFIX}...\`.`);
  const api: SocietyApi = { apiKey, apiUrl };

  if (action === "members") {
    const { society, members } = await listMembers(api);
    if (asJson) print(JSON.stringify({ society, members }, null, 2));
    else if (members.length === 0) print("No member asked to connect yet.");
    else {
      for (const member of members) {
        print(`[${member.status}] ${member.memberNumber} · ${member.holderName}`);
        print(`  asked by ${member.requestedBy ?? "unknown"} (${member.organization}) on ${member.requestedAt.slice(0, 10)}`);
        print(`  id ${member.id}`);
      }
      if (members.some((member) => member.status === "pending")) {
        print("\nBefore you approve: confirm the request with the member, at the address or phone number YOU have on file.");
      }
    }
    return 0;
  }

  if (action === "approve" || action === "refuse") {
    if (!target) throw new Error("Missing id. Run `palindrom society members` to see the requests.");
    await decideMember(api, target, action === "approve" ? "approved" : "refused");
    print(asJson ? JSON.stringify({ ok: true }) : action === "approve" ? "Approved." : "Refused.");
    return 0;
  }

  if (action === "check" || action === "send" || action === "watch") {
    if (!target) throw new Error(action === "watch" ? "Missing folder." : "Missing file (.csv, .tsv, .xlsx).");
    const memberColumn = text(flags, "member-column");
    if (!memberColumn) throw new Error('Missing --member-column "<name of the column with the member number>".');

    if (action !== "watch") {
      const { members } = await listMembers(api);
      const outcome: FileOutcome = await processFile(api, target, { memberColumn, send: action === "send", members });
      if (asJson) print(JSON.stringify(outcome, null, 2));
      else {
        printOutcome(outcome);
        if (action === "check") print("Nothing was sent. Run `palindrom society send` with the same options to send.");
      }
      return hasFailed(outcome) ? 1 : 0;
    }

    const seconds = Number(text(flags, "interval") ?? 60);
    if (!Number.isFinite(seconds) || seconds < 5) throw new Error("--interval must be at least 5 seconds.");
    const pass = folderSender(api, target, memberColumn);
    const report = (outcomes: FolderOutcome[]) => {
      for (const outcome of outcomes) {
        if (asJson) print(JSON.stringify(outcome));
        else printOutcome(outcome);
      }
    };
    if (flags.once === true) {
      const outcomes = await pass();
      report(outcomes);
      return outcomes.some(hasFailed) ? 1 : 0;
    }
    if (!asJson) print(`Watching ${target} every ${seconds} s. Ctrl+C to stop.`);
    for (;;) {
      try {
        report(await pass());
      } catch (error) {
        // Network down, server restarting: the next pass tries again.
        process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
      }
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    }
  }

  throw new Error(`Unknown society subcommand "${action ?? ""}".`);
}
