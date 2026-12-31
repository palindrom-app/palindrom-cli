import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Far above any real export, low enough to never exhaust the memory. */
export const MAX_INPUT_BYTES = 100 * 1024 * 1024;

export function readInputFile(path: string): Buffer {
  // Check before openSync so a FIFO / named pipe never blocks, then re-verify on the open fd against TOCTOU.
  if (!statSync(path).isFile()) {
    throw new Error("Input path must be a regular file.");
  }
  const fd = openSync(path, "r");
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error("Input path must be a regular file.");
    }
    if (st.size > MAX_INPUT_BYTES) {
      throw new Error(`File too large (limit: ${MAX_INPUT_BYTES / 1024 / 1024} MB).`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(Math.max(st.size, 1), 64 * 1024);
    const scratch = Buffer.alloc(chunkSize);
    for (;;) {
      const n = readSync(fd, scratch, 0, scratch.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_INPUT_BYTES) {
        throw new Error(`File too large (limit: ${MAX_INPUT_BYTES / 1024 / 1024} MB).`);
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes a CSV where an AI assistant asked. Its request may come from text hidden in a file it read: only a NEW `.csv`,
 * inside PALINDROM_OUTPUT_DIR (default: the home folder), is allowed. Returns the real path.
 */
export function writeAssistantCsv(requested: string, content: string): string {
  const root = realpathSync(process.env.PALINDROM_OUTPUT_DIR?.trim() || homedir());
  const wanted = resolve(requested);
  if (!/[^.]\.csv$/i.test(basename(wanted))) throw new Error("outputPath must end with .csv.");
  // Real folder: a link inside the allowed folder must not lead out of it.
  const path = join(realpathSync(dirname(wanted)), basename(wanted));
  const inside = relative(root, path);
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new Error(`outputPath must be inside ${root}. Set PALINDROM_OUTPUT_DIR to allow another folder.`);
  }
  try {
    writeFileSync(path, content, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("outputPath already exists: choose another name.");
    throw error;
  }
  return path;
}
