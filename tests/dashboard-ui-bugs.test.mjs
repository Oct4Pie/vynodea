/**
 * Bug Condition Exploration Test — Dashboard UI Polish
 *
 * **Validates: Requirements 1.4, 1.5, 1.6, 1.7, 1.8, 1.9**
 *
 * This test is EXPECTED TO FAIL on unfixed code.
 * Failure confirms the bugs exist. Do NOT fix the code or the test when it fails.
 *
 * Property 1: Bug Condition — Dashboard UI Defects Exist
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import fc from "fast-check";

const ROOT = path.resolve(import.meta.dirname, "..");
const FRONTEND = path.join(ROOT, "apps/control-plane/src/frontend");
const COMPONENTS = path.join(FRONTEND, "components");
const SHARED = path.join(COMPONENTS, "shared");

// ─── Helper: read source file ────────────────────────────────────────────────
async function readSource(relativePath) {
  return fs.readFile(path.join(ROOT, relativePath), "utf8");
}

// ─── Bug 5: StatusBadge label in RuntimeCard uses connectionLabel(state) ─────
test("Bug 5 — RuntimeCard: StatusBadge label uses connectionLabel(state), not runtime.status", async () => {
  const source = await readSource("apps/control-plane/src/frontend/components/RuntimeList.tsx");

  // The RuntimeCard component should use connectionLabel(state) as the label
  // Bug: it currently uses runtime.status
  // We assert the CORRECT behavior — this test FAILS on unfixed code
  const runtimeCardSection = source.slice(source.indexOf("function RuntimeCard"));

  fc.assert(
    fc.property(fc.constant(runtimeCardSection), (code) => {
      // The StatusBadge in RuntimeCard should use connectionLabel(state) as label
      const statusBadgeMatch = code.match(/StatusBadge\s+state=\{state\}\s+label=\{([^}]+)\}/);
      assert.ok(statusBadgeMatch, "StatusBadge should exist in RuntimeCard");
      const labelValue = statusBadgeMatch[1].trim();
      // Expected: connectionLabel(state) — NOT runtime.status
      assert.ok(
        labelValue.includes("connectionLabel"),
        `StatusBadge label should use connectionLabel(state), but got: ${labelValue}`
      );
    }),
    { numRuns: 1 }
  );
});

// ─── Bug 5: StatusBadge label in RuntimeDetail uses connectionLabel(state) ───
test("Bug 5 — RuntimeDetail: StatusBadge label uses connectionLabel(state), not runtime.status", async () => {
  const source = await readSource("apps/control-plane/src/frontend/components/RuntimeDetail.tsx");

  fc.assert(
    fc.property(fc.constant(source), (code) => {
      // Find the StatusBadge usage in the page-header section
      const statusBadgeMatch = code.match(/StatusBadge\s+state=\{state\}\s+label=\{([^}]+)\}/);
      assert.ok(statusBadgeMatch, "StatusBadge should exist in RuntimeDetail");
      const labelValue = statusBadgeMatch[1].trim();
      // Expected: connectionLabel(state) — NOT runtime.status
      assert.ok(
        labelValue.includes("connectionLabel"),
        `StatusBadge label should use connectionLabel(state), but got: ${labelValue}`
      );
    }),
    { numRuns: 1 }
  );
});

// ─── Bug 6: Breadcrumbs for runtime-detail shows runtime slug, not route.id ──
test("Bug 6 — Breadcrumbs: runtime-detail displays runtime slug, not raw route.id", async () => {
  const source = await readSource("apps/control-plane/src/frontend/components/Layout.tsx");

  fc.assert(
    fc.property(fc.constant(source), (code) => {
      // Find the runtime-detail case in Breadcrumbs
      const runtimeDetailCase = code.match(/case\s+"runtime-detail":([\s\S]*?)break;/);
      assert.ok(runtimeDetailCase, "runtime-detail case should exist in Breadcrumbs");
      const caseBody = runtimeDetailCase[1];
      // The breadcrumb label should use a runtime slug lookup, NOT just route.id directly
      // Bug: currently uses { label: route.id } which shows raw ID like "rt-abc123"
      // Expected: look up runtime by ID and show runtime.slug
      const usesRawRouteId = caseBody.includes("label: route.id");
      assert.ok(
        !usesRawRouteId,
        `Breadcrumb for runtime-detail should NOT use raw route.id as label. Got: ${caseBody.trim()}`
      );
    }),
    { numRuns: 1 }
  );
});

// ─── Bug 7: SetupChecklist "Configure local machine" step logic ──────────────
test("Bug 7 — SetupChecklist: step is NOT 'done' when localSetup is null and selectedRuntime exists", async () => {
  const source = await readSource("apps/control-plane/src/frontend/components/SetupChecklist.tsx");

  fc.assert(
    fc.property(fc.constant(source), (code) => {
      // Find the class expression for "Configure local machine" step
      // Bug: `localSetup ? (localConfigured ? "done" : "current") : selectedRuntime ? "done" : ""`
      // When localSetup is null and selectedRuntime exists, it evaluates to "done" — WRONG
      const configureStepMatch = code.match(/Configure local machine[\s\S]*?className=\{`step \$\{([^}]+)\}`\}/);

      // Alternative: look for the ternary expression pattern
      const ternaryMatch = code.match(
        /localSetup\s*\?\s*\(localConfigured\s*\?\s*"done"\s*:\s*"current"\)\s*:\s*([^`]+)/
      );
      assert.ok(ternaryMatch, "Should find the localSetup ternary expression");
      const elseBranch = ternaryMatch[1].trim();

      // The else branch (when localSetup is null) should NOT evaluate to "done" when selectedRuntime exists
      // Bug: `selectedRuntime ? "done" : ""` — this marks it "done" when localSetup is null
      // Correct: `""` — never "done" when localSetup is null
      assert.ok(
        !elseBranch.includes("done"),
        `When localSetup is null, step should never be "done", but else branch is: ${elseBranch}`
      );
    }),
    { numRuns: 1 }
  );
});

// ─── Bug 8: connectorDetail() for stale runtime does NOT contain "registration" ─
test("Bug 8 — connectorDetail: stale runtime text does NOT contain 'registration'", async () => {
  const source = await readSource("apps/control-plane/src/frontend/components/shared/utils.ts");

  fc.assert(
    fc.property(fc.constant(source), (code) => {
      // Find the connectorDetail function's stale branch
      const connectorDetailMatch = code.match(/function connectorDetail[\s\S]*?(?=\nexport|\nfunction|\n\/\/\s─)/);
      assert.ok(connectorDetailMatch, "connectorDetail function should exist");
      const fnBody = connectorDetailMatch[0];

      // Find the stale state return value
      const staleMatch = fnBody.match(/state\s*===?\s*"stale"\)\s*return\s*`([^`]+)`/);
      assert.ok(staleMatch, "stale branch should exist in connectorDetail");
      const staleText = staleMatch[1];

      // The stale text should NOT contain "registration" (internal jargon)
      assert.ok(
        !staleText.toLowerCase().includes("registration"),
        `Stale connector text should not contain 'registration', but got: "${staleText}"`
      );
    }),
    { numRuns: 1 }
  );
});

// ─── Bug 9: GitHub nav item icon is NOT "⚙" ─────────────────────────────────
test("Bug 9 — Navigation: GitHub nav item icon is NOT gear (⚙)", async () => {
  const source = await readSource("apps/control-plane/src/frontend/components/Navigation.tsx");

  fc.assert(
    fc.property(fc.constant(source), (code) => {
      // Find the GitHub nav item definition
      const githubNavMatch = code.match(/\{\s*page:\s*"github"[^}]*icon:\s*"([^"]+)"/);
      if (!githubNavMatch) {
        // Try alternative ordering
        const altMatch = code.match(/page:\s*"github",\s*label:\s*"GitHub",\s*icon:\s*"([^"]+)"/);
        assert.ok(altMatch, "GitHub nav item should exist");
        const icon = altMatch[1];
        assert.notEqual(icon, "⚙", `GitHub nav icon should NOT be gear (⚙), but got: "${icon}"`);
        return;
      }
      const icon = githubNavMatch[1];
      assert.notEqual(icon, "⚙", `GitHub nav icon should NOT be gear (⚙), but got: "${icon}"`);
    }),
    { numRuns: 1 }
  );
});

// ─── Bug 4: StatusBadge renders with gap/space between icon and label ────────
test("Bug 4 — StatusBadge: CSS has gap between icon and label", async () => {
  const stylesSource = await readSource("apps/control-plane/src/frontend/styles.css");

  fc.assert(
    fc.property(fc.constant(stylesSource), (css) => {
      // Find the .status-badge rule
      // The .status-badge should have display: inline-flex and gap property
      // Bug: currently no gap between icon span and label text

      // Look for .status-badge rule with gap
      const statusBadgeRuleMatch = css.match(/\.status-badge\s*\{([^}]+)\}/g);
      assert.ok(statusBadgeRuleMatch, ".status-badge CSS rule should exist");

      // Check if any .status-badge rule contains gap
      const hasGap = statusBadgeRuleMatch.some(
        (rule) => rule.includes("gap") && rule.includes("inline-flex")
      );
      assert.ok(
        hasGap,
        `.status-badge should have display: inline-flex and gap for spacing between icon and label`
      );
    }),
    { numRuns: 1 }
  );
});
