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
