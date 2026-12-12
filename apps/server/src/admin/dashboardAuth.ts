// SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const LOGIN_TTL_MS = 10 * 60_000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60_000;
export const DASHBOARD_SESSION_COOKIE = "vynodea_dashboard";

export function dashboardKeyPath(dataDir: string): string {
  return path.join(dataDir, "dashboard-key");
}

function loadKey(dataDir: string): Buffer {
  const file = dashboardKeyPath(dataDir);
  try {
    const key = Buffer.from(fs.readFileSync(file, "utf8").trim(), "base64url");
    if (key.length >= 32) return key;
  } catch {}
  fs.mkdirSync(dataDir, { recursive: true });
  const key = crypto.randomBytes(32);
  try {
    fs.writeFileSync(file, key.toString("base64url"), { mode: 0o600, flag: "wx" });
    return key;
  } catch {
    return Buffer.from(fs.readFileSync(file, "utf8").trim(), "base64url");
  }
}

function mac(key: Buffer, value: string): string {
  return crypto.createHmac("sha256", key).update(value).digest("base64url");
}

function macMatches(key: Buffer, value: string, expected: string): boolean {
  const actual = Buffer.from(mac(key, value));
  const given = Buffer.from(expected);
  return actual.length === given.length && crypto.timingSafeEqual(actual, given);
}

// Names the key without revealing it, so the CLI can tell whether a dashboard
// already on a port accepts its sign-in links.
export function dashboardKeyId(dataDir: string): string {
  return mac(loadKey(dataDir), "key-id").slice(0, 16);
}

export function dashboardLoginUrl(dataDir: string, baseUrl: string): string {
  const key = loadKey(dataDir);
  const exp = Date.now() + LOGIN_TTL_MS;
  const nonce = crypto.randomBytes(12).toString("base64url");
  const url = new URL("/auth/login", baseUrl);
  url.searchParams.set("token", `v1.${exp}.${nonce}.${mac(key, `login.${exp}.${nonce}`)}`);
  return url.href;
}

export class DashboardSessions {
  private readonly usedNonces = new Map<string, number>();

  constructor(private readonly dataDir: string) {}

  redeemLoginToken(token: string): string | undefined {
    const [version, expRaw, nonce, signature] = token.split(".");
    const exp = Number(expRaw);
    if (version !== "v1" || !nonce || !signature || !Number.isFinite(exp) || exp < Date.now()) return undefined;
    const key = loadKey(this.dataDir);
    if (!macMatches(key, `login.${exp}.${nonce}`, signature)) return undefined;
    this.pruneNonces();
    if (this.usedNonces.has(nonce)) return undefined;
    this.usedNonces.set(nonce, exp);
    return this.issueSession();
  }

  issueSession(): string {
    const exp = Date.now() + SESSION_TTL_MS;
    return `v1.${exp}.${mac(loadKey(this.dataDir), `session.${exp}`)}`;
  }

  isValidSession(value: string | undefined): boolean {
    if (!value) return false;
    const [version, expRaw, signature] = value.split(".");
    const exp = Number(expRaw);
    if (version !== "v1" || !signature || !Number.isFinite(exp) || exp < Date.now()) return false;
    return macMatches(loadKey(this.dataDir), `session.${exp}`, signature);
  }

  private pruneNonces(): void {
    const now = Date.now();
    for (const [nonce, exp] of this.usedNonces) if (exp < now) this.usedNonces.delete(nonce);
  }
}

export function dashboardSessionCookie(value: string, secure: boolean): string {
  const parts = [`${DASHBOARD_SESSION_COOKIE}=${value}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}
