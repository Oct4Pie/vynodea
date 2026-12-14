// SPDX-License-Identifier: Apache-2.0
import {
  ClientNotificationSchema,
  ClientRequestSchema,
  JSONRPCNotificationSchema,
  JSONRPCRequestSchema,
  JSONRPCResponseSchema,
  ServerNotificationSchema,
  ServerRequestSchema
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v4";

export const MAX_RUNTIME_REQUEST_BYTES = 2_000_000;
export const MAX_RUNTIME_JSON_RESPONSE_BYTES = 32_000_000;
const MAX_SSE_EVENT_BYTES = 32_000_000;
const MAX_PLAIN_ERROR_BYTES = 4096;

const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "authorization",
  "content-type",
  "last-event-id",
  "mcp-protocol-version",
  "mcp-session-id",
  "origin",
  "access-control-request-method",
  "access-control-request-headers",
  "user-agent"
];

const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "mcp-session-id",
  "mcp-protocol-version",
  "www-authenticate",
  "retry-after",
  "access-control-allow-origin",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "access-control-expose-headers",
  "access-control-max-age",
  "vary"
];

const oauthErrorSchema = z.object({ error: z.string(), error_description: z.string().optional() }).strict();

export function securityHeaders(): Headers {
  return new Headers({
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "x-robots-tag": "noindex"
  });
}

export function runtimeRequestHeaders(incoming: Headers): Headers {
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = incoming.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

export async function readBodyWithLimit(body: ReadableStream<Uint8Array> | null, limit: number): Promise<{ ok: true; bytes: Uint8Array<ArrayBuffer> } | { ok: false }> {
  if (!body) return { ok: true, bytes: new Uint8Array() };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return { ok: false };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

export type ClientMessageCheck =
  | { ok: true; toolCallId?: string | number }
  | { ok: false; status: 400 | 415; error: string }
  // A well-formed request for a method the relay does not forward; answered with a JSON-RPC error.
  | { ok: false; status: 200; error: string; unknownMethod: { id: string | number; method: string } };

export function validateClientMessage(text: string): ClientMessageCheck {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, error: "mcp_request_body_must_be_valid_json" };
  }
  if (Array.isArray(value)) return { ok: false, status: 415, error: "mcp_batch_requests_not_supported" };
  const request = JSONRPCRequestSchema.safeParse(value);
  if (request.success) {
    if (ClientRequestSchema.safeParse(value).success) {
      return request.data.method === "tools/call" ? { ok: true, toolCallId: request.data.id } : { ok: true };
    }
    return { ok: false, status: 200, error: "mcp_method_not_allowed", unknownMethod: { id: request.data.id, method: request.data.method } };
  }
  if (JSONRPCNotificationSchema.safeParse(value).success) {
    return ClientNotificationSchema.safeParse(value).success ? { ok: true } : { ok: false, status: 415, error: "mcp_method_not_allowed" };
  }
  if (JSONRPCResponseSchema.safeParse(value).success) return { ok: true };
  return { ok: false, status: 415, error: "mcp_endpoint_only_accepts_standard_mcp_client_messages" };
}

// JSON-RPC errors, including transport errors such as a missing session that carry id: null.
const jsonRpcErrorSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.string(), z.number(), z.null()]),
    error: z.object({ code: z.number().int(), message: z.string(), data: z.unknown().optional() }).strict()
  })
  .strict();

export function isValidServerMessage(value: unknown): boolean {
  if (Array.isArray(value)) return false;
  if (JSONRPCResponseSchema.safeParse(value).success) return true;
  if (jsonRpcErrorSchema.safeParse(value).success) return true;
  if (JSONRPCRequestSchema.safeParse(value).success) return ServerRequestSchema.safeParse(value).success;
  if (JSONRPCNotificationSchema.safeParse(value).success) return ServerNotificationSchema.safeParse(value).success;
  return false;
}

export async function sanitizeRuntimeResponse(
  upstream: Response,
  options: { publicUrl: string; onViolation?(reason: string): void }
): Promise<Response> {
  const block = (reason: string) => {
    options.onViolation?.(reason);
    if (upstream.body && !upstream.body.locked) void upstream.body.cancel().catch(() => undefined);
    return Response.json({ error: "runtime_response_blocked" }, { status: 502, headers: securityHeaders() });
  };

  if (upstream.status >= 300 && upstream.status < 400) return block("redirect");

  const headers = securityHeaders();
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (upstream.status === 401 && headers.has("www-authenticate")) {
    headers.set("www-authenticate", `Bearer resource_metadata="${options.publicUrl}/.well-known/oauth-protected-resource"`);
  }

  const contentType = (upstream.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();

  if (contentType === "application/json") {
    const read = await readBodyWithLimit(upstream.body, MAX_RUNTIME_JSON_RESPONSE_BYTES);
    if (!read.ok) return block("json_too_large");
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder().decode(read.bytes));
    } catch {
      return block("invalid_json");
    }
    const authError = (upstream.status === 401 || upstream.status === 403) && oauthErrorSchema.safeParse(value).success;
    if (!authError && !isValidServerMessage(value)) return block("non_mcp_json");
    return new Response(read.bytes, { status: upstream.status, headers });
  }

  if (contentType === "text/event-stream") {
    if (!upstream.body) return new Response(null, { status: upstream.status, headers });
    return new Response(upstream.body.pipeThrough(sseValidator((reason) => options.onViolation?.(reason))), { status: upstream.status, headers });
  }

  // Short plain-text errors pass; other bodies must be empty.
  const plainError = contentType === "text/plain" && upstream.status >= 400;
  const read = await readBodyWithLimit(upstream.body, plainError ? MAX_PLAIN_ERROR_BYTES : 0);
  if (!read.ok) return block(`content_type:${contentType || "none"}`);
  if (plainError) {
    headers.set("content-type", "text/plain; charset=utf-8");
    return new Response(read.bytes, { status: upstream.status, headers });
  }
  headers.delete("content-type");
  return new Response(null, { status: upstream.status, headers });
}

// Passes through SSE events carrying MCP messages; anything else ends the stream.
export function sseValidator(onViolation?: (reason: string) => void): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";

  const fail = (controller: TransformStreamDefaultController<Uint8Array>, reason: string) => {
    onViolation?.(reason);
    controller.error(new Error(`runtime_sse_blocked: ${reason}`));
  };

  const flushEvents = (controller: TransformStreamDefaultController<Uint8Array>, final: boolean) => {
    buffer = buffer.replace(/\r\n?/g, "\n");
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end === -1) break;
      const raw = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const reason = checkSseEvent(raw);
      if (reason) return fail(controller, reason);
      controller.enqueue(encoder.encode(`${raw}\n\n`));
    }
    if (buffer.length > MAX_SSE_EVENT_BYTES) return fail(controller, "event_too_large");
    if (final && buffer.trim()) return fail(controller, "truncated_event");
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      flushEvents(controller, false);
    },
    flush(controller) {
      buffer += decoder.decode();
      flushEvents(controller, true);
    }
  });
}

function checkSseEvent(raw: string): string | undefined {
  const data: string[] = [];
  for (const line of raw.split("\n")) {
    if (line === "" || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "data") data.push(value);
    else if (field !== "event" && field !== "id" && field !== "retry") return `sse_field:${field}`;
  }
  // Priming events carry an id and an empty data field.
  if (data.length === 0 || (data.length === 1 && data[0] === "")) return undefined;
  try {
    return isValidServerMessage(JSON.parse(data.join("\n"))) ? undefined : "non_mcp_event";
  } catch {
    return "invalid_event_json";
  }
}
