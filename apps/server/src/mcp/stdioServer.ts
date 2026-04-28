import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "./toolRegistry.js";
import type { RuntimeController } from "../runtime/runtimeController.js";

export async function startStdioServer(controller: RuntimeController): Promise<void> {
  const server = createMcpServer(controller);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
