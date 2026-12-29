/** The key and the data never travel in clear, except to this machine (tests). */
export function assertSecureUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("The Palindrom URL is not valid.");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new Error("The Palindrom URL must use https.");
  return url;
}

/** Every call to Palindrom goes through here: https only, no redirect, never waits forever. */
export async function callPalindrom(
  api: { apiKey: string; apiUrl: string; fetchImpl?: typeof fetch },
  path: string,
  options: { body?: string; timeoutMs?: number } = {},
): Promise<{ response: Response; json: Record<string, unknown> | null }> {
  const url = assertSecureUrl(`${api.apiUrl.replace(/\/+$/, "")}${path}`);
  const response = await (api.fetchImpl ?? fetch)(url, {
    method: options.body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${api.apiKey}`, "Content-Type": "application/json" },
    body: options.body,
    redirect: "error",
    signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
  });
  const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  return { response, json };
}
