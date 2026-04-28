import express from "express";
import pg from "pg";

const app = express();
const port = Number(process.env.PORT ?? "3001");
const databaseUrl = process.env.DATABASE_URL ?? "postgresql://app:app@postgres:5432/app";

app.get("/api/health", async (_req, res) => {
  const client = new pg.Client({ connectionString: databaseUrl });
  try {
    await client.connect();
    const result = await client.query("select 1 as ok");
    res.json({ message: `api ok (db ${result.rows[0].ok})` });
  } catch (error) {
    res.json({ message: `api ok (db unavailable: ${error instanceof Error ? error.message : String(error)})` });
  } finally {
    await client.end().catch(() => undefined);
  }
});

app.listen(port, "0.0.0.0", () => {
  console.log(`api listening on ${port}`);
});
