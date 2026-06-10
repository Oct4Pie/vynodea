// SPDX-License-Identifier: Apache-2.0
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "./toolRegistry.js";
import type { Logger } from "../logging/logger.js";
import type { RuntimeController } from "../runtime/runtimeController.js";

export async function startStdioServer(controller: RuntimeController, logger?: Logger): Promise<void> {
  logger?.info("Starting MCP stdio server");
  const server = createMcpServer(controller, undefined, logger, {});
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger?.info("MCP stdio server connected");
}
