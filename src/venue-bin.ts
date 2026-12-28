import { runCli } from "./cli.js";

// Convenience alias binary: `palindrom-venue <subcommand>` -> `palindrom venue <subcommand>` (or `mcp --profile venue`).
const args = process.argv.slice(2);
const forwarded = args[0] === "mcp" ? ["mcp", "--profile", "venue", ...args.slice(1)] : ["venue", ...args];

void runCli(forwarded).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
});
