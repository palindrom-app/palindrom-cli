import { createInterface } from "node:readline";
import { Writable } from "node:stream";

/** Reads a secret without showing it: typed in a terminal, or piped (`… < key.txt`). Never in the shell's history. */
export async function readSecret(question: string): Promise<string> {
  const typed = Boolean(process.stdin.isTTY);
  if (typed) process.stderr.write(question);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const lines = createInterface({ input: process.stdin, output: silent, terminal: typed });
  try {
    return await new Promise<string>((resolve, reject) => {
      lines.once("line", (line) => resolve(line.trim()));
      lines.once("SIGINT", () => reject(new Error("Cancelled.")));
      lines.once("close", () => resolve(""));
    });
  } finally {
    lines.close();
    if (typed) process.stderr.write("\n");
  }
}
