import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { listMembers, sendPart, type SocietyMember } from "../src/society/client.js";
import { folderSender, processFile } from "../src/society/send.js";
import { trustMember } from "../src/society/trust.js";
import { parseDelimited, readTable, splitByMember } from "../src/society/split.js";

const dir = mkdtempSync(join(tmpdir(), "palindrom-society-"));
// Never the real list of this computer.
beforeAll(() => void vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config")));
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const FILE = `No membre;Nom;Titre;Montant
0042;Alice Exemple;"Neige; ""douce""";12,50
42;Bruno Secret;Pluie;99,99
 00 42 ;Alice Exemple;Été;3,00
;;Orpheline;1,00
0077;Chloé Secret;Vent;5,00
`;
const member = (id: string, memberNumber: string, status: SocietyMember["status"] = "approved"): SocietyMember => ({
  id,
  memberNumber,
  status,
  holderName: "Alice Exemple",
  organization: "Éditions fictives",
  requestedBy: "a@test.invalid",
  requestedAt: "2026-12-29T00:00:00.000Z",
});

/** Records what leaves the computer. */
function server(members: SocietyMember[], answer: () => Response = () => Response.json({ result: "added" }, { status: 201 })) {
  const sent: Array<{ connectionId: string; content: string }> = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    if (init?.method === "GET") return Response.json({ society: "artisti", members });
    const response = answer();
    if (response.ok) sent.push(JSON.parse(String(init?.body)) as (typeof sent)[number]);
    return response;
  }) as typeof fetch;
  return { sent, api: { apiKey: "palindrom_society_test", apiUrl: "https://app.test.invalid", fetchImpl } };
}

describe("splitting a distribution", () => {
  it("keeps every other member on the computer", () => {
    const report = splitByMember("d.csv", parseDelimited(FILE), "no membre", [member("a", "0042"), member("z", "0099")]);
    expect(report).toMatchObject({ lines: 5, linesWithoutMember: 1, linesKept: 2, absent: ["0099"] });
    expect(report.parts).toHaveLength(1);
    expect(report.parts[0]!.content).toBe(
      'No membre,Nom,Titre,Montant\n0042,Alice Exemple,"Neige; ""douce""","12,50"\n00 42,Alice Exemple,Été,"3,00"\n',
    );
  });

  it("never guesses the member column, nor reads a damaged file", () => {
    const table = parseDelimited(FILE);
    expect(() => splitByMember("d.csv", table, "Membre", [])).toThrow(/No column/);
    expect(() => splitByMember("d.csv", { headers: ["No", "no"], rows: [] }, "No", [])).toThrow(/Several columns/);
    expect(() => parseDelimited('No;Titre\n1;"Neige\n2;Pluie\n')).toThrow(/never ends/);
    expect(() => parseDelimited("No;Titre\n1;a;b\n")).toThrow(/more cells/);
  });

  it("reads quoted headers, tabs and an empty file", () => {
    expect(parseDelimited('"No","Titre; version"\n"1","Neige"\n')).toEqual({ headers: ["No", "Titre; version"], rows: [["1", "Neige"]] });
    expect(parseDelimited("No\tTitre\n1\tNeige\n").headers).toEqual(["No", "Titre"]);
    expect(parseDelimited("")).toEqual({ headers: [], rows: [] });
  });

  it("reads files in the Windows encoding", () => {
    const path = join(dir, "windows.txt");
    writeFileSync(path, Buffer.from("No;Titre\n1;Été\n", "latin1"));
    expect(readTable(path).rows).toEqual([["1", "Été"]]);
    rmSync(path);
  });
});

describe("sending", () => {
  const path = join(dir, "distribution.csv");
  writeFileSync(path, FILE);
  const old = new Date(Date.now() - 60_000);
  utimesSync(path, old, old);

  it("sends nothing on a check, and only confirmed members on a send", async () => {
    const members = [member("a", "0042"), member("c", "0077", "pending"), member("b", "42", "refused")];
    const { api, sent } = server(members);
    const options = { memberColumn: "No membre", members, trusted: () => true };
    expect((await processFile(api, path, { ...options, send: false })).members).toEqual([{ memberNumber: "0042", lines: 2, result: "ready" }]);
    expect(sent).toEqual([]);
    await processFile(api, path, { ...options, send: true });
    expect(sent.map((part) => part.connectionId)).toEqual(["a"]);
    expect(JSON.stringify(sent)).not.toContain("Secret");
  });

  it("sends a watched file once, again after a failure or for a new member", async () => {
    const members = [member("a", "0042")];
    let down = true;
    const { api, sent } = server(members, () =>
      down ? Response.json({ error: "unexpected" }, { status: 500 }) : Response.json({ result: "added" }, { status: 201 }),
    );
    trustMember(members[0]!);
    const pass = folderSender(api, dir, "No membre");
    expect(await pass()).toMatchObject([{ members: [{ result: "failed", error: "unexpected" }] }]);
    down = false;
    expect(await pass()).toMatchObject([{ members: [{ result: "added" }] }]);
    expect(await pass()).toEqual([]);
    // Approved on the server only (stolen key): nothing leaves. Then confirmed on this computer.
    members.push(member("c", "0077"));
    expect(await pass()).toMatchObject([{ unconfirmed: [{ id: "c", memberNumber: "0077" }] }]);
    expect(sent.map((part) => part.connectionId)).toEqual(["a", "a"]);
    trustMember(members[1]!);
    await pass();
    expect(sent.map((part) => part.connectionId)).toEqual(["a", "a", "a", "c"]);
    // Still being written: left for later.
    expect(await folderSender(api, dir, "No membre", () => old.getTime() + 1_000)()).toEqual([]);
  });

  it("refuses another kind of key, a clear connection and a part too large", async () => {
    const { api } = server([]);
    await expect(listMembers({ ...api, apiKey: "palindrom_venue_x" })).rejects.toThrow(/society key/);
    await expect(listMembers({ ...api, apiUrl: "http://app.test.invalid" })).rejects.toThrow(/https/);
    await expect(sendPart(api, { id: "a", memberNumber: "1", lines: 1, content: "x".repeat(4_000_000) })).rejects.toThrow("too_large");
  });
});
