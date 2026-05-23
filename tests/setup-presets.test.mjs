import assert from "node:assert/strict";
import test from "node:test";
import {
  RUNTIME_IMAGE_PRESETS,
  SETUP_PACKAGE_PRESETS,
  SETUP_SCRIPT_TEMPLATES
} from "../packages/shared/dist/index.js";

test("shared setup preset metadata stays authoritative", () => {
  assert.deepEqual(
    RUNTIME_IMAGE_PRESETS.map((preset) => preset.name),
    ["vynodea", "node22", "python312", "go123", "rust"]
  );
  assert.ok(RUNTIME_IMAGE_PRESETS.some((preset) => preset.image === "node:22-bookworm"));
  assert.ok(RUNTIME_IMAGE_PRESETS.some((preset) => preset.description.includes("pip")));

  assert.deepEqual(
    SETUP_PACKAGE_PRESETS.map((preset) => preset.name),
    ["essentials", "git", "curl", "python", "database", "media", "browser"]
  );
  assert.ok(SETUP_PACKAGE_PRESETS.some((preset) => preset.packages.includes("openssh-client")));
  assert.ok(SETUP_PACKAGE_PRESETS.some((preset) => preset.packages.includes("python-is-python3")));

  assert.deepEqual(
    SETUP_SCRIPT_TEMPLATES.map((template) => template.name),
    ["node-pnpm", "node-npm", "python-uv", "python-pip", "playwright", "rust", "go"]
  );
  assert.ok(SETUP_SCRIPT_TEMPLATES.some((template) => template.script.includes("playwright install --with-deps")));
});
