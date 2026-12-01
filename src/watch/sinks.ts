/** Appends each value as one JSON line to a file (Node, Bun, Deno). Returns the function to call per event. */
export function appendJsonl(path: string): (value: unknown) => Promise<void> {
  return async (value) => {
    const fs = await import('node:fs/promises');
    const { dirname } = await import('node:path');
    await fs.mkdir(dirname(path), { recursive: true });
    await fs.appendFile(path, JSON.stringify(value) + '\n');
  };
}

/** POSTs each value as JSON to a URL (a webhook). Throws on a non-2xx answer. */
export function postJson(url: string, init: { headers?: Record<string, string>; fetch?: typeof fetch } = {}): (value: unknown) => Promise<void> {
  const doFetch = init.fetch ?? fetch;
  return async (value) => {
    const res = await doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...init.headers },
      body: JSON.stringify(value),
    });
    if (!res.ok) throw new Error(`postJson: ${url} answered HTTP ${res.status}`);
  };
}
