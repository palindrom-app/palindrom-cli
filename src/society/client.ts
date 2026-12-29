import { SOCIETY_KEY_PREFIX } from "../client.js";
import type { MemberPart } from "./split.js";

export type SocietyMember = {
  id: string;
  memberNumber: string;
  holderName: string;
  organization: string;
  requestedBy: string | null;
  requestedAt: string;
  status: "pending" | "approved" | "refused";
};

export type SocietyApi = { apiKey: string; apiUrl: string; fetchImpl?: typeof fetch };
export type SendResult = "added" | "to_confirm" | "already_received";

/** Same limit as the server. */
export const MAX_REQUEST_BYTES = 4_000_000;

async function call(api: SocietyApi, path: string, body?: string): Promise<Record<string, unknown>> {
  if (!api.apiKey.startsWith(SOCIETY_KEY_PREFIX)) throw new Error(`Expected a society key starting with "${SOCIETY_KEY_PREFIX}".`);
  const url = new URL(`${api.apiUrl.replace(/\/+$/, "")}${path}`);
  // Statements hold names and amounts: never in clear, except to this machine (tests).
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) throw new Error("The Palindrom URL must use https.");
  const response = await (api.fetchImpl ?? fetch)(url, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${api.apiKey}`, "Content-Type": "application/json" },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(300_000),
  });
  const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok || !json) throw new Error(typeof json?.error === "string" ? json.error : `HTTP ${response.status}`);
  return json;
}

export async function listMembers(api: SocietyApi): Promise<{ society: string; members: SocietyMember[] }> {
  return (await call(api, "/api/societies/members")) as unknown as { society: string; members: SocietyMember[] };
}

export async function decideMember(api: SocietyApi, id: string, decision: "approved" | "refused"): Promise<void> {
  await call(api, "/api/societies/members", JSON.stringify({ id, decision }));
}

export async function sendPart(api: SocietyApi, part: MemberPart): Promise<SendResult> {
  const body = JSON.stringify({ connectionId: part.id, content: part.content });
  if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) throw new Error("too_large");
  return (await call(api, "/api/societies/statements", body)).result as SendResult;
}
