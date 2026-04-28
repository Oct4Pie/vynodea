import { loadConfig } from "./config.js";
import { DockerProvider } from "./runtime/providers/docker/DockerProvider.js";
import { RuntimeController } from "./runtime/runtimeController.js";
import { startHttpServer, type HttpServerHandle } from "./mcp/httpServer.js";
import { startStdioServer } from "./mcp/stdioServer.js";
import { startDashboardServer, type DashboardServerHandle } from "./admin/dashboardServer.js";

export { loadConfig } from "./config.js";
export { startDashboardServer };

export function createRuntimeController(): RuntimeController {
  const config = loadConfig();
  return new RuntimeController(config, new DockerProvider(config.defaultImage, { strictContainers: config.strictContainers }));
}

export async function runStdioMcpServer(): Promise<void> {
  const controller = createRuntimeController();
  await startStdioServer(controller);
}

export async function runHttpMcpServer(): Promise<HttpServerHandle> {
  const config = loadConfig();
  const controller = new RuntimeController(config, new DockerProvider(config.defaultImage, { strictContainers: config.strictContainers }));
  return startHttpServer(controller, config);
}

export async function runDashboardServer(input: { host?: string; port?: number } = {}): Promise<DashboardServerHandle> {
  const config = loadConfig();
  const controller = new RuntimeController(config, new DockerProvider(config.defaultImage, { strictContainers: config.strictContainers }));
  return startDashboardServer(controller, config, input);
}
