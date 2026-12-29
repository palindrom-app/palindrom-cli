import type { PalindromProfile } from "../types.js";
import { handleJsonRpcMessage, type McpOptions } from "./server.js";

/** Nobody answered: the submission is refused. */
const ANSWER_MS = 10 * 60_000;

type Message = { id?: unknown; method?: unknown; params?: unknown; result?: unknown };

/** One client connected on stdio. Can ask the PERSON a question through their client (MCP "elicitation"), when it supports it. */
export function createMcpSession(profile: PalindromProfile, send: (message: Record<string, unknown>) => void, options: McpOptions = {}) {
  let canAsk = false;
  let asked = 0;
  const waiting = new Map<string, (approved: boolean) => void>();

  const confirm = (message: string) =>
    new Promise<boolean>((resolve) => {
      asked += 1;
      const id = `palindrom-confirm-${asked}`;
      const timer = setTimeout(() => waiting.get(id)?.(false), ANSWER_MS);
      waiting.set(id, (approved) => {
        clearTimeout(timer);
        waiting.delete(id);
        resolve(approved);
      });
      send({
        jsonrpc: "2.0",
        id,
        method: "elicitation/create",
        params: {
          message,
          requestedSchema: {
            type: "object",
            properties: { approve: { type: "boolean", title: "I checked this and approve sending it to Palindrom", default: false } },
            required: ["approve"],
          },
        },
      });
    });

  return {
    async receive(line: string): Promise<void> {
      if (!line.trim()) return;
      let message: Message | null;
      try {
        message = JSON.parse(line) as Message | null;
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      if (message && typeof message === "object" && message.method === undefined && ("result" in message || "error" in message)) {
        // The person's answer. Anything but a clear yes is a no.
        const answer = message.result as { action?: unknown; content?: { approve?: unknown } } | undefined;
        waiting.get(String(message.id))?.(answer?.action === "accept" && answer.content?.approve === true);
        return;
      }
      if (message?.method === "initialize") {
        const params = message.params as { capabilities?: { elicitation?: unknown } } | undefined;
        const elicitation = params?.capabilities?.elicitation;
        // `{}` means forms. A client may also only support opening a page (`url`).
        canAsk = Boolean(elicitation && typeof elicitation === "object" && (!("url" in elicitation) || "form" in elicitation));
      }
      const reply = await handleJsonRpcMessage(profile, message, { ...options, confirm: canAsk ? confirm : undefined });
      if (reply) send(reply);
    },
    /** The client left: every question still open is refused. */
    close(): void {
      for (const answer of [...waiting.values()]) answer(false);
    },
  };
}
