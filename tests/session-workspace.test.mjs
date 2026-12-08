import assert from "node:assert/strict";
import test from "node:test";
import { createSessionRuntimeController } from "../apps/server/dist/mcp/sessionController.js";

test("calls without workspaceId use the attached workspace", async () => {
  const echo = async (input) => input;
  const fake = { taskList: echo, taskCreate: echo, serviceLogs: echo, restartService: echo, insertAround: echo, browserEvaluate: echo };
  const controller = createSessionRuntimeController(fake, { attachedWorkspaceId: "ws_attached" });
  for (const method of Object.keys(fake)) {
    assert.equal((await controller[method]({})).workspaceId, "ws_attached", method);
  }
  assert.equal((await controller.taskList({ workspaceId: "ws_other" })).workspaceId, "ws_other");
});

test("long output is saved in the workspace the call named", async () => {
  const { boundedText } = await import("../apps/server/dist/mcp/toolRegistry.js");
  let saved;
  const fake = { saveToolOutput: async (input) => ((saved = input), { path: "/tmp/out.txt", bytes: 1 }) };
  const controller = createSessionRuntimeController(fake, {});
  await boundedText(controller, "x".repeat(500), { maxOutputChars: 100, prefix: "git-show", workspaceId: "ws_named" });
  assert.equal(saved.workspaceId, "ws_named");
});
