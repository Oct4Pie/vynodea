import assert from "node:assert/strict";
import test from "node:test";
import { connectorIsStale, normalizeConnectorTargetUrl, withLiveness } from "../apps/control-plane/dist/shared/controlPlane.js";
import { sanitizeRuntimeResponse, validateClientMessage } from "../apps/control-plane/dist/shared/runtimeProxy.js";

const runtime = {
  id: "rt_1",
  userId: "u1",
  slug: "demo",
  hostname: "demo-rt.vynodea.dev",
  publicUrl: "https://demo-rt.vynodea.dev",
  connectorTokenHash: "",
  localService: "http://127.0.0.1:3939",
  status: "connected",
  targetUrl: "https://a.trycloudflare.com",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z"
};

test("connectors without a recent heartbeat are reported as errored", () => {
  const now = Date.parse("2026-01-01T00:10:00.000Z");
  const fresh = { ...runtime, targetUpdatedAt: "2026-01-01T00:09:30.000Z" };
  const stale = { ...runtime, targetUpdatedAt: "2026-01-01T00:05:00.000Z" };
  assert.equal(connectorIsStale(fresh, now), false);
  assert.equal(connectorIsStale(stale, now), true);
  assert.equal(withLiveness(stale, now).status, "error");
  assert.match(withLiveness(stale, now).lastError, /No connector heartbeat/);
});

test("connector targets must be plain quick tunnel origins", () => {
  assert.equal(normalizeConnectorTargetUrl("https://a-b.trycloudflare.com/"), "https://a-b.trycloudflare.com");
  for (const bad of ["http://a.trycloudflare.com", "https://evil.example.com", "https://a.trycloudflare.com/x", "https://u:p@a.trycloudflare.com", "https://a.trycloudflare.com:8443"]) {
    assert.throws(() => normalizeConnectorTargetUrl(bad), undefined, bad);
  }
  assert.equal(normalizeConnectorTargetUrl("http://127.0.0.1:4000", ["http://127.0.0.1:4000"]), "http://127.0.0.1:4000");
});

test("only MCP client messages are forwarded to runtimes", () => {
  assert.deepEqual(validateClientMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })), { ok: true });
  assert.deepEqual(validateClientMessage(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })), { ok: true });
  assert.deepEqual(validateClientMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })), { ok: true });
  assert.deepEqual(validateClientMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "proxy/fetch" })), {
    ok: false,
    status: 200,
    error: "mcp_method_not_allowed",
    unknownMethod: { id: 1, method: "proxy/fetch" }
  });
  assert.equal(validateClientMessage(JSON.stringify({ jsonrpc: "2.0", method: "notifications/proxy" })).status, 415);
  assert.equal(validateClientMessage(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }])).ok, false);
  assert.equal(validateClientMessage("not json").ok, false);
});

test("runtime responses are filtered to MCP content with safe headers", async () => {
  const ok = await sanitizeRuntimeResponse(
    Response.json({ jsonrpc: "2.0", id: 1, result: {} }, { headers: { "set-cookie": "a=b", "mcp-session-id": "s1" } }),
    { publicUrl: runtime.publicUrl }
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("set-cookie"), null);
  assert.equal(ok.headers.get("mcp-session-id"), "s1");
  assert.equal(ok.headers.get("x-content-type-options"), "nosniff");

  const html = await sanitizeRuntimeResponse(new Response("<h1>x</h1>", { headers: { "content-type": "text/html" } }), { publicUrl: runtime.publicUrl });
  assert.equal(html.status, 502);
  const redirect = await sanitizeRuntimeResponse(new Response(null, { status: 302, headers: { location: "https://evil.example" } }), { publicUrl: runtime.publicUrl });
  assert.equal(redirect.status, 502);
  const plainError = await sanitizeRuntimeResponse(new Response("Unauthorized", { status: 401, headers: { "www-authenticate": "Bearer" } }), { publicUrl: runtime.publicUrl });
  assert.equal(plainError.status, 401);
  assert.equal(plainError.headers.get("www-authenticate"), `Bearer resource_metadata="${runtime.publicUrl}/.well-known/oauth-protected-resource"`);
  const accepted = await sanitizeRuntimeResponse(new Response(null, { status: 202 }), { publicUrl: runtime.publicUrl });
  assert.equal(accepted.status, 202);
  const noSession = await sanitizeRuntimeResponse(
    Response.json({ jsonrpc: "2.0", error: { code: -32000, message: "Bad Request: No valid session ID provided" }, id: null }, { status: 400 }),
    { publicUrl: runtime.publicUrl }
  );
  assert.equal(noSession.status, 400);
  const extraFields = await sanitizeRuntimeResponse(Response.json({ jsonrpc: "2.0", id: null, error: { code: 1, message: "x" }, html: "<b>" }, { status: 400 }), {
    publicUrl: runtime.publicUrl
  });
  assert.equal(extraFields.status, 502);
});

test("SSE streams end at the first non-MCP event", async () => {
  const valid = 'id: 1\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n';
  const sse = (body) => new Response(body, { headers: { "content-type": "text/event-stream" } });
  const good = await sanitizeRuntimeResponse(sse(`id: 0\ndata:\n\n${valid}`), { publicUrl: runtime.publicUrl });
  assert.equal(await good.text(), `id: 0\ndata:\n\n${valid}`);
  const bad = await sanitizeRuntimeResponse(sse(`${valid}data: {"phish":true}\n\n`), { publicUrl: runtime.publicUrl });
  await assert.rejects(bad.text());
});
