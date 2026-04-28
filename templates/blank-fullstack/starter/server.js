import express from "express";
import pg from "pg";
import { createClient } from "redis";

const app = express();
const port = Number(process.env.PORT ?? "3000");
const databaseUrl = process.env.DATABASE_URL ?? "postgresql://app:app@postgres:5432/app";
const redisUrl = process.env.REDIS_URL ?? "redis://redis:6379";

app.get("/api/health", async (_req, res) => {
  const postgres = new pg.Client({ connectionString: databaseUrl });
  const redis = createClient({ url: redisUrl });
  const body = {
    postgres: "unavailable",
    redis: "unavailable"
  };

  try {
    await postgres.connect();
    const result = await postgres.query("select 1 as ok");
    body.postgres = String(result.rows[0].ok);
  } catch {
    // Best-effort status endpoint for a starter template.
  } finally {
    await postgres.end().catch(() => undefined);
  }

  try {
    await redis.connect();
    await redis.ping();
    body.redis = "ok";
  } catch {
    // Best-effort status endpoint for a starter template.
  } finally {
    await redis.quit().catch(() => undefined);
  }

  res.json(body);
});

app.get("/", (_req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Blank Full Stack</title>
  </head>
  <body style="font-family: system-ui, sans-serif; padding: 2rem">
    <h1>Blank Full Stack</h1>
    <p>Node app on port 3000 with Postgres and Redis sidecars.</p>
  </body>
</html>`);
});

app.listen(port, "0.0.0.0", () => {
  console.log(`blank-fullstack listening on ${port}`);
});
