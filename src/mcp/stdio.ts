import { createInterface } from "node:readline";
import { detectProfileFromApiKey, resolveCredentials } from "../client.js";
import type { PalindromProfile } from "../types.js";
import { createMcpSession } from "./session.js";

/** Starts the stdio MCP loop (newline-delimited JSON-RPC 2.0). */
export function startMcpStdioServer(explicitProfile?: PalindromProfile): void {
  const profile = explicitProfile ?? detectProfileFromApiKey(resolveCredentials().apiKey);
  if (!profile) {
    process.stderr.write(
      "Error: specify --profile producer or --profile venue (or set PALINDROM_API_KEY with palindrom_producer_... or palindrom_venue_...).\n",
    );
    process.exit(1);
  }
  const session = createMcpSession(profile, (message) => process.stdout.write(`${JSON.stringify(message)}\n`));
  const lines = createInterface({ input: process.stdin, terminal: false });
  // Not awaited: the person's answer to a question arrives on a later line.
  lines.on("line", (line) => {
    void session.receive(line).catch((error: unknown) => {
      process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  });
  lines.on("close", () => session.close());
}
