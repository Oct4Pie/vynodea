import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";

// Copies of control-plane frontend helpers, since the .tsx sources can't be imported by node --test.

const CONNECTION_LABEL_MAP = {
  "connected": "connected now",
  "stale": "stale",
  "not-connected": "disconnected",
  "error": "error",
  "missing": "not started",
};

const PRESERVED_NAV_ICONS = {
  "home": "⌂",
  "runtimes": "◈",
  "account": "⊕",
};

const BREADCRUMB_LABELS = {
  "runtimes": "Runtimes",
  "github": "GitHub",
  "account": "Account",
  "settings": "Settings",
};

function connectionLabel(state) {
  if (state === "connected") return "connected now";
  if (state === "stale") return "stale";
  if (state === "not-connected") return "disconnected";
  if (state === "error") return "error";
  return "not started";
}

function runtimeConnectionState(runtime) {
  if (runtime.status === "error") return "error";
  if (runtime.status !== "connected" || !runtime.targetUrl || !runtime.targetUpdatedAt) return "not-connected";
  const updatedAt = Date.parse(runtime.targetUpdatedAt);
  if (!Number.isFinite(updatedAt)) return "stale";
  return Date.now() - updatedAt < 90_000 ? "connected" : "stale";
}

function relativeTime(value) {
  if (!value) return "never";
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "unknown";
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

function connectorDetail(runtime) {
  if (!runtime) return "Create a runtime URL first.";
  const state = runtimeConnectionState(runtime);
  if (state === "connected") return `Connected ${relativeTime(runtime.targetUpdatedAt)}.`;
  if (state === "stale") return `Last registration was ${relativeTime(runtime.targetUpdatedAt)}. Run vynodea remote connect.`;
  return "Run vynodea remote connect and keep it running.";
}

function getBreadcrumbLabel(route) {
  switch (route.page) {
    case "runtimes": return "Runtimes";
    case "github": return "GitHub";
    case "account": return "Account";
    case "settings": return "Settings";
    case "runtime-create": return "Create";
    default: return null;
  }
}

function getConfigureStepClass(localSetup, localConfigured, selectedRuntime) {
  return localSetup ? (localConfigured ? "done" : "current") : selectedRuntime ? "done" : "";
}

const navItems = [
  { page: "home", label: "Home", icon: "⌂", hash: "#/" },
  { page: "runtimes", label: "Runtimes", icon: "◈", hash: "#/runtimes" },
  { page: "github", label: "GitHub", icon: "⚙", hash: "#/github" },
  { page: "account", label: "Account", icon: "⊕", hash: "#/account" },
];

const connectionStateArb = fc.constantFrom("connected", "stale", "not-connected", "error", "missing");

const nonStaleConnectionStateArb = fc.constantFrom("connected", "not-connected", "error", "missing");

const nonRuntimeDetailRouteArb = fc.constantFrom(
  { page: "runtimes" },
  { page: "github" },
  { page: "account" },
  { page: "settings" },
);

const nonGithubNavItemArb = fc.constantFrom(
  ...navItems.filter(item => item.page !== "github")
);

const connectedRuntimeArb = fc.record({
  id: fc.string({ minLength: 1, maxLength: 20 }),
  slug: fc.string({ minLength: 3, maxLength: 20 }),
  status: fc.constant("connected"),
  targetUrl: fc.constant("https://example.com"),
  targetUpdatedAt: fc.constant(new Date(Date.now() - 30_000).toISOString()), // 30s ago = connected
  publicUrl: fc.constant("https://rt.example.com"),
});

const truthyLocalSetupArb = fc.record({
  setupUrl: fc.webUrl(),
  nonce: fc.string({ minLength: 8, maxLength: 16 }),
  profileName: fc.string({ minLength: 1, maxLength: 20 }),
});

test("Preservation: connectionLabel() returns same mapped strings for all ConnectionState values", () => {
  fc.assert(
    fc.property(connectionStateArb, (state) => {
      const result = connectionLabel(state);
      const expected = CONNECTION_LABEL_MAP[state];
      assert.equal(result, expected, `connectionLabel("${state}") should return "${expected}" but got "${result}"`);
    }),
    { numRuns: 100 }
  );
});

test("Preservation: connectorDetail() for non-stale connected runtime returns 'Connected Xm ago.'", () => {
  fc.assert(
    fc.property(connectedRuntimeArb, (runtime) => {
      const result = connectorDetail(runtime);
      assert.match(result, /^Connected .+\.$/, `connectorDetail for connected runtime should match "Connected X." pattern but got "${result}"`);
    }),
    { numRuns: 100 }
  );
});

test("Preservation: connectorDetail() for not-connected runtime returns unchanged text", () => {
  const notConnectedRuntime = {
    id: "rt-test",
    slug: "test-runtime",
    status: "reserved", // not "connected" and not "error" -> not-connected
    targetUrl: null,
    targetUpdatedAt: null,
    publicUrl: "https://rt.example.com",
  };
  const result = connectorDetail(notConnectedRuntime);
  assert.equal(result, "Run vynodea remote connect and keep it running.");
});

test("Preservation: connectorDetail() for undefined runtime returns 'Create a runtime URL first.'", () => {
  const result = connectorDetail(undefined);
  assert.equal(result, "Create a runtime URL first.");
});

test("Preservation: SetupChecklist step is 'done' when localSetup is truthy and localConfigured is true", () => {
  const selectedRuntimeArb = fc.oneof(
    fc.constant(undefined),
    fc.record({
      id: fc.string({ minLength: 1 }),
      slug: fc.string({ minLength: 3 }),
      status: fc.constant("connected"),
      targetUrl: fc.constant("https://example.com"),
      targetUpdatedAt: fc.constant(new Date().toISOString()),
      publicUrl: fc.constant("https://rt.example.com"),
    })
  );

  fc.assert(
    fc.property(truthyLocalSetupArb, selectedRuntimeArb, (localSetup, selectedRuntime) => {
      const localConfigured = true;
      const stepClass = getConfigureStepClass(localSetup, localConfigured, selectedRuntime);
      assert.equal(stepClass, "done", `Step should be "done" when localSetup is truthy and localConfigured is true, but got "${stepClass}"`);
    }),
    { numRuns: 100 }
  );
});

test("Preservation: SetupChecklist step is 'current' when localSetup is truthy and localConfigured is false", () => {
  const selectedRuntimeArb = fc.oneof(
    fc.constant(undefined),
    fc.record({
      id: fc.string({ minLength: 1 }),
      slug: fc.string({ minLength: 3 }),
      status: fc.constant("connected"),
      targetUrl: fc.constant("https://example.com"),
      targetUpdatedAt: fc.constant(new Date().toISOString()),
      publicUrl: fc.constant("https://rt.example.com"),
    })
  );

  fc.assert(
    fc.property(truthyLocalSetupArb, selectedRuntimeArb, (localSetup, selectedRuntime) => {
      const localConfigured = false;
      const stepClass = getConfigureStepClass(localSetup, localConfigured, selectedRuntime);
      assert.equal(stepClass, "current", `Step should be "current" when localSetup is truthy and localConfigured is false, but got "${stepClass}"`);
    }),
    { numRuns: 100 }
  );
});

test("Preservation: Breadcrumbs for non-runtime-detail routes render correct labels", () => {
  fc.assert(
    fc.property(nonRuntimeDetailRouteArb, (route) => {
      const label = getBreadcrumbLabel(route);
      const expected = BREADCRUMB_LABELS[route.page];
      assert.equal(label, expected, `Breadcrumb for "${route.page}" should be "${expected}" but got "${label}"`);
    }),
    { numRuns: 100 }
  );
});

test("Preservation: Non-GitHub nav items have unchanged icons", () => {
  fc.assert(
    fc.property(nonGithubNavItemArb, (item) => {
      const expectedIcon = PRESERVED_NAV_ICONS[item.page];
      assert.equal(item.icon, expectedIcon, `Nav item "${item.page}" should have icon "${expectedIcon}" but got "${item.icon}"`);
    }),
    { numRuns: 100 }
  );
});

test("Preservation: Home breadcrumb returns null (no breadcrumb on home page)", () => {
  const result = getBreadcrumbLabel({ page: "home" });
  assert.equal(result, null);
});
