// SPDX-License-Identifier: Apache-2.0
export type JsonBody = Record<string, unknown> | unknown[] | string | number | boolean | null | undefined;

export async function fetchJson<T = any>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(await responseErrorMessage(response));
  return response.json() as Promise<T>;
}

export async function fetchJsonDelete<T = unknown>(url: string): Promise<T> {
  const response = await fetch(url, { method: "DELETE" });
  if (!response.ok) throw new Error(await responseErrorMessage(response));
  return response.json() as Promise<T>;
}

export async function fetchText(url: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(await responseErrorMessage(response));
  return response.text();
}

export async function postJson<T = any>(url: string, body: JsonBody = {}): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(await responseErrorMessage(response));
  return response.json() as Promise<T>;
}

async function responseErrorMessage(response: Response): Promise<string> {
  const text = await response.text();
  const fallback = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
  if (!text) return fallback;
  try {
    const body = JSON.parse(text) as { error?: unknown };
    if (body?.error) return String(body.error);
  } catch {
    // Plain text error response.
  }
  const trimmed = text.trim();
  // Avoid surfacing raw HTML error pages (e.g. from proxies or gateways) in the UI.
  if (trimmed.startsWith("<") || trimmed.length > 200) return fallback;
  return trimmed;
}
