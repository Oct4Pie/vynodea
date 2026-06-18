#!/usr/bin/env node

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webDistDir = path.join(rootDir, "apps", "web", "dist");
const serverWebDir = path.join(rootDir, "apps", "server", "web");

async function assertFile(filePath, label) {
  try {
    const stat = await fs.stat(filePath);
    if (stat.isFile()) return;
  } catch {
    // handled below
  }
  throw new Error(`${label} is missing. Run the web build before copying server dashboard assets.`);
}

await assertFile(path.join(webDistDir, "index.html"), "Web dashboard index");
await fs.rm(serverWebDir, { recursive: true, force: true });
await fs.mkdir(serverWebDir, { recursive: true });
await fs.copyFile(path.join(webDistDir, "index.html"), path.join(serverWebDir, "index.html"));
await fs.cp(path.join(webDistDir, "assets"), path.join(serverWebDir, "assets"), { recursive: true });
