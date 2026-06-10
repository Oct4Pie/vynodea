// SPDX-License-Identifier: Apache-2.0
import path from "node:path";

export { ControlPlaneService, HttpError, badRequest, conflict, normalizeSlug, notFound, redactedRuntime, redactedRuntimes } from "../shared/controlPlane.js";

export function controlPlaneStaticRoot(importMetaUrl: string): string {
  return path.resolve(path.dirname(new URL(importMetaUrl).pathname), "../client");
}
