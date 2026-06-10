// SPDX-License-Identifier: Apache-2.0
import { loadConfig } from "./config.js";
import { createLogger } from "./logging/logger.js";
import { DockerProvider } from "./runtime/providers/docker/DockerProvider.js";
import { RuntimeController } from "./runtime/runtimeController.js";
import { startHttpServer, type HttpServerHandle } from "./mcp/httpServer.js";
import { startStdioServer } from "./mcp/stdioServer.js";
import { startDashboardServer, type DashboardServerHandle } from "./admin/dashboardServer.js";

export { loadConfig } from "./config.js";
export { startDashboardServer };

export function createRuntimeController(): RuntimeController {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, logPath: config.runtimeLogPath });
  return new RuntimeController(config, new DockerProvider(config.defaultImage, { strictContainers: config.strictContainers }), logger);
}

export async function runStdioMcpServer(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, logPath: config.runtimeLogPath });
  const controller = new RuntimeController(config, new DockerProvider(config.defaultImage, { strictContainers: config.strictContainers }), logger);
  await startStdioServer(controller, logger);
}

export async function runHttpMcpServer(): Promise<HttpServerHandle> {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, logPath: config.runtimeLogPath });
  const controller = new RuntimeController(config, new DockerProvider(config.defaultImage, { strictContainers: config.strictContainers }), logger);
  return startHttpServer(controller, config, logger);
}

export async function runDashboardServer(input: { host?: string; port?: number } = {}): Promise<DashboardServerHandle> {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, logPath: config.runtimeLogPath });
  const controller = new RuntimeController(config, new DockerProvider(config.defaultImage, { strictContainers: config.strictContainers }), logger);
  return startDashboardServer(controller, config, input, logger);
}
