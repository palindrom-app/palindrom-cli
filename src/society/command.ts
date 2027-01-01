import { resolveCredentials, SOCIETY_KEY_PREFIX } from "../client.js";
import { printable } from "../safety/text.js";
import { decideMember, listMembers, type SocietyApi } from "./client.js";
import { forgetMember, trustedMembers, trustMember } from "./trust.js";
import { folderSender, processFile, type FileOutcome, type FolderOutcome } from "./send.js";

type Flags = Record<string, string | boolean>;
const text = (flags: Flags, key: string) => {
  if (flags[key] === undefined) return undefined;
  if (typeof flags[key] !== "string") throw new Error(`Missing value for --${key}.`);
  return flags[key] as string;
};
const checkFlags = (flags: Flags, allowed: readonly string[]) => {
  const unknown = Object.keys(flags).find((flag) => !allowed.includes(flag));
  if (unknown) throw new Error(`Unknown option --${unknown}.`);
};
const print = (line: string) => process.stdout.write(`${line}\n`);

/** For a person. Names, files and errors come from elsewhere: they must not be able to rewrite the screen. */
const say = (line: string) => print(printable(line));

const RESULT = {
  ready: "ready to send",
  added: "added",
  to_confirm: "received, the member must confirm the format once",
  already_received: "already received",
  failed: "FAILED",
} as const;

function printOutcome(outcome: FolderOutcome): void {
  if ("error" in outcome) {
    say(`${outcome.file}: ERROR ${outcome.error}`);
    return;
  }
  say(`${outcome.file}: ${outcome.lines} lines`);
  say(`  ${outcome.linesKept} lines of other members stay on this computer`);
  if (outcome.linesWithoutMember > 0) say(`  ${outcome.linesWithoutMember} lines have no member number: to check, never sent`);
  if (outcome.absent.length > 0) say(`  Confirmed members not in this file: ${outcome.absent.join(", ")}`);
  if (outcome.unconfirmed.length > 0) {
    say("  NOT SENT, approved in Palindrom but never on this computer. Check each one, then `palindrom society approve <id>`:");
    for (const member of outcome.unconfirmed) say(`    ${member.memberNumber} · id ${member.id}`);
  }
  for (const member of outcome.members) {
    say(`  ${member.memberNumber}: ${member.lines} lines, ${RESULT[member.result] ?? member.result}${member.error ? ` (${member.error})` : ""}`);
  }
}

const hasFailed = (outcome: FolderOutcome) => "error" in outcome || outcome.members.some((member) => member.result === "failed");

/** `palindrom society …`. Throws on a wrong use; returns the exit code. */
export async function runSociety(action: string | undefined, target: string | undefined, flags: Flags, others: readonly string[] = []): Promise<number> {
  const asJson = flags.json === true || flags.json === "true";
  const { apiKey, apiUrl } = resolveCredentials({ apiKey: text(flags, "key"), apiUrl: text(flags, "api-url") });
  if (!apiKey) throw new Error(`Missing API key. Run \`palindrom auth login\` with a ${SOCIETY_KEY_PREFIX}... key.`);
  const api: SocietyApi = { apiKey, apiUrl };

  if (action === "members") {
    checkFlags(flags, ["key", "api-url", "json"]);
    const { society, members } = await listMembers(api);
    const trusted = trustedMembers();
    const here = (member: (typeof members)[number]) => member.status === "approved" && trusted(member);
    if (asJson) print(JSON.stringify({ society, members: members.map((member) => ({ ...member, confirmedHere: here(member) })) }, null, 2));
    else if (members.length === 0) print("No member asked to connect yet.");
    else {
      for (const member of members) {
        say(`[${member.status}${member.status === "approved" && !here(member) ? ", NOT confirmed on this computer" : ""}] ${member.memberNumber} · ${member.holderName}`);
        say(`  asked by ${member.requestedBy ?? "unknown"} (${member.organization}) on ${member.requestedAt.slice(0, 10)}`);
        say(`  id ${member.id}`);
      }
      if (members.some((member) => member.status === "pending")) {
        print("");
        print("Before you approve: confirm the request with the member, at the address or phone number YOU have on file.");
      }
    }
    return 0;
  }

  if (action === "approve" || action === "refuse") {
    checkFlags(flags, ["key", "api-url", "json"]);
    if (!target) throw new Error("Missing id. Run `palindrom society members` to see the requests.");
    const { members } = await listMembers(api);
    const chosen = [...new Set([target, ...others])].map((id) => {
      const member = members.find((candidate) => candidate.id === id);
      if (!member) throw new Error(`Unknown id "${id}". Nothing was changed. Run \`palindrom society members\` to see the requests.`);
      return member;
    });
    for (const member of chosen) {
      if (action === "refuse") forgetMember(member.id);
      const decision = action === "approve" ? "approved" : "refused";
      if (member.status !== decision) await decideMember(api, member.id, decision);
      if (action === "approve") trustMember(member);
      if (!asJson) say(`${action === "approve" ? "Approved" : "Refused"}: ${member.memberNumber} · ${member.holderName}`);
    }
    if (asJson) print(JSON.stringify({ ok: true }));
    return 0;
  }

  if (action === "check" || action === "send" || action === "watch") {
    checkFlags(
      flags,
      action === "watch" ? ["member-column", "once", "interval", "key", "api-url", "json"] : ["member-column", "key", "api-url", "json"],
    );
    if (!target) throw new Error(action === "watch" ? "Missing folder." : "Missing file (.csv, .tsv, .xlsx).");
    const memberColumn = text(flags, "member-column");
    if (!memberColumn) throw new Error('Missing --member-column "<name of the column with the member number>".');

    if (action !== "watch") {
      const { members } = await listMembers(api);
      const outcome: FileOutcome = await processFile(api, target, { memberColumn, send: action === "send", members, trusted: trustedMembers() });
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
    if (flags.once === true || flags.once === "true") {
      const outcomes = await pass();
      if (asJson) print(JSON.stringify({ directory: target, outcomes }, null, 2));
      else for (const outcome of outcomes) printOutcome(outcome);
      return outcomes.some(hasFailed) ? 1 : 0;
    }
    if (!asJson) say(`Watching ${target} every ${seconds} s. Ctrl+C to stop.`);
    let lastErrors = new Map<string, string>();
    for (;;) {
      const errors = new Map<string, string>();
      try {
        for (const outcome of await pass()) {
          if ("error" in outcome) {
            errors.set(outcome.file, outcome.error);
            if (lastErrors.get(outcome.file) === outcome.error) continue;
          }
          if (asJson) print(JSON.stringify(outcome));
          else printOutcome(outcome);
        }
      } catch (error) {
        // Network down, server restarting: the next pass tries again.
        const message = error instanceof Error ? error.message : String(error);
        errors.set("", message);
        if (lastErrors.get("") !== message) {
          if (asJson) print(JSON.stringify({ file: target, error: message }));
          else process.stderr.write(`Error: ${printable(message)}\n`);
        }
      }
      lastErrors = errors;
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    }
  }

  throw new Error(`Unknown society subcommand "${action ?? ""}".`);
}
