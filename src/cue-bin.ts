import { runCli } from "./cli.js";

// Convenience alias binary: `palindrom-cue <subcommand>` -> `palindrom cue <subcommand>` (or `mcp --profile producer`).
const args = process.argv.slice(2);
const forwarded = args[0] === "mcp" ? ["mcp", "--profile", "producer", ...args.slice(1)] : ["cue", ...args];

void runCli(forwarded).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
});
