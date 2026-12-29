import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMcpSession } from "../src/mcp/session.js";
import { runSociety } from "../src/society/command.js";
import { trustedMembers, trustMember, trustPath } from "../src/society/trust.js";

const dir = mkdtempSync(join(tmpdir(), "palindrom-approval-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => void vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(join(dir, "config-"))));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Sent = { id?: unknown; method?: string; params?: { message: string }; result?: { protocolVersion?: string; isError?: boolean } };

describe("an assistant that submits", () => {
  const call = {
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "palindrom_venue_submit", arguments: { concerts: [{ artist: "Groupe\u001b[2K X", performedOn: "2026-01-02", amountBeforeTaxes: 50 }] } },
  };
  async function connect(capabilities: Record<string, unknown>, protocolVersion = "2025-06-18") {
    const sent: Sent[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ok: true, added: 1, skippedExisting: 0, skippedUpcoming: 0 }));
    const session = createMcpSession("venue", (message) => sent.push(message as Sent), {
      apiKey: "palindrom_venue_test",
      apiUrl: "https://app.test.invalid",
      fetchImpl,
    });
    await session.receive(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion, capabilities } }));
    const result = () => sent.find((message) => message.id === 7)?.result;
    return { session, sent, fetchImpl, result };
  }

  it("sends only after the person said yes, seeing what leaves", async () => {
    const { session, sent, fetchImpl, result } = await connect({ elicitation: {} });
    const done = session.receive(JSON.stringify(call));
    await vi.waitFor(() => expect(sent.at(-1)?.method).toBe("elicitation/create"));
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(sent.at(-1)!.params!.message).toContain("2026-01-02 Groupe\uFFFD[2K X: $50");
    await session.receive(JSON.stringify({ jsonrpc: "2.0", id: sent.at(-1)!.id, result: { action: "accept", content: { approve: true } } }));
    await done;
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(result()).toMatchObject({ isError: false });
  });

  it.each([
    ["declined", { result: { action: "decline" } }],
    ["accepted without the box", { result: { action: "accept", content: { approve: false } } }],
    ["failed", { error: { code: -1, message: "no" } }],
  ])("sends nothing when the question is %s", async (_name, answer) => {
    const { session, sent, fetchImpl, result } = await connect({ elicitation: { form: {} } });
    const done = session.receive(JSON.stringify(call));
    await vi.waitFor(() => expect(sent.at(-1)?.method).toBe("elicitation/create"));
    await session.receive(JSON.stringify({ jsonrpc: "2.0", id: sent.at(-1)!.id, ...answer }));
    await done;
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result()).toMatchObject({ isError: true });
  });

  it("sends nothing when the client cannot ask, or leaves", async () => {
    const mute = await connect({});
    await mute.session.receive(JSON.stringify(call));
    expect(mute.result()).toMatchObject({ isError: true });
    const gone = await connect({ elicitation: {} });
    const done = gone.session.receive(JSON.stringify(call));
    await vi.waitFor(() => expect(gone.sent.at(-1)?.method).toBe("elicitation/create"));
    gone.session.close();
    await done;
    expect(mute.fetchImpl).not.toHaveBeenCalled();
    expect(gone.fetchImpl).not.toHaveBeenCalled();
  });

  it("skips the question only when the person set it so", async () => {
    vi.stubEnv("PALINDROM_MCP_SUBMIT", "allow");
    const { session, fetchImpl } = await connect({});
    await session.receive(JSON.stringify(call));
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("answers with a protocol version the client knows", async () => {
    const version = async (wanted: string) => (await connect({}, wanted)).sent[0]!.result!.protocolVersion;
    expect(await version("2025-06-18")).toBe("2025-06-18");
    expect(await version("2025-03-26")).toBe("2024-11-05");
    expect(await version("2099-01-01")).toBe("2025-11-25");
  });
});

describe("members confirmed on this computer", () => {
  const member = { id: "a", memberNumber: "0042", holderName: "Alice Exemple", organization: "É", requestedBy: null, requestedAt: "2026-12-29", status: "pending" };
  const flags = { key: "palindrom_society_test", "api-url": "https://app.test.invalid" };

  it("records an approval, forgets a refusal, and changes nothing for an unknown id", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const posted: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "POST") posted.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, society: "artisti", members: [member] });
    });
    await expect(runSociety("approve", "a", flags, ["unknown"])).rejects.toThrow(/Unknown id/);
    expect(posted).toEqual([]);
    await runSociety("approve", "a", flags);
    expect(posted).toEqual([{ id: "a", decision: "approved" }]);
    expect(trustedMembers()(member)).toBe(true);
    // The server cannot point the same request to someone else's lines.
    expect(trustedMembers()({ id: "a", memberNumber: "42" })).toBe(false);
    if (process.platform !== "win32") expect(statSync(trustPath()).mode & 0o777).toBe(0o600);
    await runSociety("refuse", "a", flags);
    expect(trustedMembers()(member)).toBe(false);
  });

  it("never replaces a damaged list", () => {
    trustMember(member);
    writeFileSync(trustPath(), "{");
    expect(() => trustMember(member)).toThrow(/damaged/);
    expect(readFileSync(trustPath(), "utf8")).toBe("{");
  });
});

it("reads the key without an argument, and never repeats it", () => {
  const home = mkdtempSync(join(dir, "login-"));
  const run = (input: string) =>
    execFileSync(process.execPath, ["--import", "tsx", "src/cli.ts", "auth", "login"], {
      input,
      encoding: "utf8",
      env: { ...process.env, XDG_CONFIG_HOME: home },
      stdio: ["pipe", "pipe", "pipe"],
    });
  expect(() => run("")).toThrow(/Missing API key/);
  expect(existsSync(join(home, "palindrom", "config.json"))).toBe(false);
  expect(run("palindrom_venue_secret123\n")).not.toContain("secret123");
  expect(readFileSync(join(home, "palindrom", "config.json"), "utf8")).toContain("palindrom_venue_secret123");
}, 20_000);

it("gives the README's readers the version of this package", () => {
  const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
  const versions = [...readFileSync("README.md", "utf8").matchAll(/@palindrom-app\/cli(?:@([\d.]+))?/g)].map((match) => match[1]);
  expect(versions.length).toBeGreaterThan(0);
  expect(new Set(versions)).toEqual(new Set([version]));
});
