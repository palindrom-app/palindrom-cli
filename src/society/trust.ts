import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configPath } from "../client.js";
import { normalizeMemberNumber } from "./split.js";

/*
 * Members confirmed ON THIS COMPUTER (id → member number). The server alone is not enough: with a stolen society key, someone
 * could approve themselves there, and the next distribution would send them another member's lines.
 */

type TrustedMembers = Record<string, string>;
type Identity = { id: string; memberNumber: string };

export function trustPath(): string {
  return join(dirname(configPath()), "approved-members.json");
}

function readTrusted(): TrustedMembers {
  const path = trustPath();
  if (!existsSync(path)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    raw = null;
  }
  // Never taken for an empty list: the next approval would erase the others.
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.values(raw).some((number) => typeof number !== "string")) {
    throw new Error(`The list of confirmed members is damaged: ${path}`);
  }
  return raw as TrustedMembers;
}

function writeTrusted(members: TrustedMembers): void {
  const path = trustPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // Replaced in one step: `watch` may be reading it.
  const next = `${path}.${process.pid}.tmp`;
  writeFileSync(next, `${JSON.stringify(members, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(next, 0o600);
  } catch {
    // Ignore on platforms where chmod is unsupported.
  }
  renameSync(next, path);
}

export function trustMember({ id, memberNumber }: Identity): void {
  writeTrusted({ ...readTrusted(), [id]: normalizeMemberNumber(memberNumber) });
}

export function forgetMember(id: string): void {
  const { [id]: known, ...others } = readTrusted();
  if (known !== undefined) writeTrusted(others);
}

/** Read again at each pass. The number is checked too: the server cannot point a confirmed id to other lines. */
export function trustedMembers(): (member: Identity) => boolean {
  const trusted = new Map(Object.entries(readTrusted()));
  return ({ id, memberNumber }) => trusted.get(id) === normalizeMemberNumber(memberNumber);
}
