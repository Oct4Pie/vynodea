import { Hono } from "hono";
import { z } from "zod/v4";
import { zValidator } from "@hono/zod-validator";
import { createRuntimeRequestSchema } from "./validation.js";
import { HttpError, redactedRuntime, redactedRuntimes, type ControlPlaneService } from "./controlPlane.js";
import type { RuntimeRegistration } from "./types.js";

interface ControlPlaneApiDeps {
  service: ControlPlaneService;
  afterRuntimeProvisioned?(runtime: RuntimeRegistration): void | Promise<void>;
  afterTunnelTokenRotated?(runtime: RuntimeRegistration): void | Promise<void>;
}

export function createControlPlaneApi(deps: ControlPlaneApiDeps) {
  const app = new Hono();

  app.onError((error, c) => {
    const status = error instanceof HttpError ? error.status : error instanceof z.ZodError ? 400 : 500;
    return c.json({ error: error instanceof Error ? error.message : String(error) }, status as 400 | 404 | 409 | 413 | 500);
  });

  const routes = app
    .get("/health", (c) => c.json({ ok: true }))
    .get("/api/summary", async (c) => {
      const summary = await deps.service.summary();
      return c.json({ ...summary, runtimes: redactedRuntimes(summary.runtimes) });
    })
    .get("/api/runtimes", async (c) => c.json(redactedRuntimes(await deps.service.listRuntimes())))
    .post("/api/runtimes", zValidator("json", createRuntimeRequestSchema), async (c) => {
      const runtime = await deps.service.createRuntime(c.req.valid("json"));
      await deps.afterRuntimeProvisioned?.(runtime);
      return c.json(redactedRuntime(runtime), 201);
    })
    .get("/api/runtimes/:id", async (c) => c.json(redactedRuntime(await deps.service.getRuntime(c.req.param("id")))))
    .get("/api/runtimes/:id/connection-bundle", async (c) => c.json(await deps.service.connectionBundle(c.req.param("id"))))
    .post("/api/runtimes/:id/rotate-token", async (c) => {
      const runtime = await deps.service.rotateTunnelToken(c.req.param("id"));
      await deps.afterTunnelTokenRotated?.(runtime);
      return c.json(redactedRuntime(runtime));
    });

  return routes;
}

export type ControlPlaneApi = ReturnType<typeof createControlPlaneApi>;
