// SPDX-License-Identifier: Apache-2.0
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "./toolRegistry.js";
import type { McpSessionState } from "./sessionController.js";
import type { Logger } from "../logging/logger.js";
import type { RuntimeController } from "../runtime/runtimeController.js";

export async function startStdioServer(controller: RuntimeController, logger?: Logger): Promise<void> {
  logger?.info("Starting MCP stdio server");
  const session: McpSessionState = {};
  const server = createMcpServer(controller, undefined, logger, session);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger?.info("MCP stdio server connected");

  // Clients end a stdio session by closing stdin or signalling the process; mark the
  // agent gone so it stops showing up in other agents' presence lists.
  let ending = false;
  const end = async () => {
    if (ending) return;
    ending = true;
    if (session.agentId) await controller.agents.end(session.agentId).catch(() => undefined);
    process.exit(0);
  };
  process.stdin.once("end", () => void end());
  process.once("SIGTERM", () => void end());
  process.once("SIGINT", () => void end());
}
