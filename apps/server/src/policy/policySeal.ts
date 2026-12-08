// SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Policy files are signed with a key kept next to them. Sandboxed commands can't see the data folder,
// so they can't forge a signature; a hand edit or a stray tool write shows up as a bad seal.
export function policyKey(dataDir: string): { key: Buffer; created: boolean } {
  const file = path.join(dataDir, "policy.key");
  try {
    return { key: fs.readFileSync(file), created: false };
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const key = crypto.randomBytes(32);
  try {
    fs.writeFileSync(file, key, { mode: 0o600, flag: "wx" });
    signLegacyFile(path.join(dataDir, "approval.json"), key);
    return { key, created: true };
  } catch {
    // Another process created it first.
    return { key: fs.readFileSync(file), created: false };
  }
}

// Settings written before signing existed are trusted once, when the key is first made.
function signLegacyFile(file: string, key: Buffer): void {
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return;
  }
  if (!value || typeof value !== "object" || "seal" in value) return;
  fs.writeFileSync(file, `${JSON.stringify({ ...value, seal: sealOf(key, value) }, null, 2)}\n`, { mode: 0o600 });
}

export function sealOf(key: Buffer, value: unknown): string {
  return crypto.createHmac("sha256", key).update(stableJson(value)).digest("base64url");
}

export function sealMatches(key: Buffer, value: unknown, seal: string | undefined): boolean {
  if (!seal) return false;
  const expected = Buffer.from(sealOf(key, value));
  const actual = Buffer.from(seal);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([name, item]) => `${JSON.stringify(name)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}
