import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { version: string; bin: Record<string, string>; scripts: { build: string } };
const folder = mkdtempSync(join(tmpdir(), "palindrom-cli-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("published binary", () => {
  it("is alone, so that `npx @palindrom-app/cli` knows what to run", () => {
    expect(Object.keys(pkg.bin)).toEqual(["palindrom"]);
  });

  it("runs through a link named `palindrom`, as npm installs it", () => {
    execFileSync("pnpm", ["run", "build"], { stdio: "ignore" });
    const link = join(folder, "palindrom");
    symlinkSync(resolve(pkg.bin.palindrom!), link);
    expect(execFileSync(process.execPath, [link, "--version"], { encoding: "utf8" })).toContain(pkg.version);
  }, 30_000);
});
