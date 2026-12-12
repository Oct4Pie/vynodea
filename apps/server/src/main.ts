// SPDX-License-Identifier: Apache-2.0
import { loadConfig } from "./config.js";
import { createLogger } from "./logging/logger.js";
import type { RuntimeConfig } from "./config.js";
import { DockerProvider } from "./runtime/providers/docker/DockerProvider.js";
import { DeviceProvider } from "./runtime/providers/device/DeviceProvider.js";
import { RuntimeProviderRouter } from "./runtime/providers/router/RuntimeProviderRouter.js";
import { RuntimeController } from "./runtime/runtimeController.js";
import { startHttpServer, type HttpServerHandle } from "./mcp/httpServer.js";
import { startStdioServer } from "./mcp/stdioServer.js";
import { startDashboardServer, type DashboardServerHandle } from "./admin/dashboardServer.js";

export { loadConfig } from "./config.js";
export { startDashboardServer };
export { dashboardKeyId, dashboardLoginUrl } from "./admin/dashboardAuth.js";
export { runAsOperator } from "./runtime/actorContext.js";
export { formatRule, parseDuration, parseRule } from "./policy/permissions.js";
export { AuditLogger } from "./audit/auditLogger.js";
export { browserInstallCommand } from "./runtime/browserSession.js";
export { deviceSandboxAvailability } from "./runtime/providers/device/sandbox.js";
export { completeOnboarding, loadApprovalSettings, onboardingState, updateApprovalPolicy } from "./policy/approvalSettings.js";

function createRuntimeProvider(config: RuntimeConfig): RuntimeProviderRouter {
  return new RuntimeProviderRouter({
    docker: new DockerProvider(config.defaultImage),
    device: new DeviceProvider({ dataDir: config.dataDir })
  });
}

export function createRuntimeController(): RuntimeController {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, logPath: config.runtimeLogPath });
  return new RuntimeController(config, createRuntimeProvider(config), logger);
}

export async function runStdioMcpServer(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, logPath: config.runtimeLogPath });
  const controller = new RuntimeController(config, createRuntimeProvider(config), logger);
  await startStdioServer(controller, logger);
}

export async function runHttpMcpServer(): Promise<HttpServerHandle> {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, logPath: config.runtimeLogPath });
  const controller = new RuntimeController(config, createRuntimeProvider(config), logger);
  return startHttpServer(controller, config, logger);
}

export async function runDashboardServer(input: { host?: string; port?: number } = {}): Promise<DashboardServerHandle> {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, logPath: config.runtimeLogPath });
  const controller = new RuntimeController(config, createRuntimeProvider(config), logger);
  return startDashboardServer(controller, config, input, logger);
}
