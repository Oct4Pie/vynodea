// SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  DEFAULT_APPROVAL_POLICY,
  PolicyDeniedError,
  approvalPolicySchema,
  commandThresholdSchema,
  type ApprovalPolicy,
  type OnboardingState
} from "@vynodea/shared";

export interface ApprovalSettingsConfig {
  dataDir: string;
  approvalSecretPath?: string;
}

const storedSettingsSchema = z.object({
  version: z.literal(2),
  passwordHash: z.string().optional(),
  policy: approvalPolicySchema,
  onboardedAt: z.string().optional(),
  updatedAt: z.string()
});

const legacySettingsSchema = z.object({
  secret: z.string().optional(),
  riskThreshold: z.enum(["never", "blocked", "high", "medium"]).optional(),
  approvalRiskThreshold: z.enum(["never", "blocked", "high", "medium"]).optional()
});

type StoredSettings = z.infer<typeof storedSettingsSchema>;

export interface ApprovalSettings {
  policy: ApprovalPolicy;
  passwordSet: boolean;
  onboardedAt?: string;
  envManaged: { password: boolean; threshold: boolean };
}

const cache = new Map<string, { mtimeMs: number; settings: StoredSettings }>();

export function approvalSettingsPath(config: ApprovalSettingsConfig): string {
  return config.approvalSecretPath ?? path.join(config.dataDir, "approval.json");
}

export function loadApprovalSettings(config: ApprovalSettingsConfig): ApprovalSettings {
  const stored = readStored(config);
  let policy = stored.policy;
  const envThreshold = process.env.VYNODEA_APPROVAL_RISK_THRESHOLD;
  if (envThreshold) {
    policy = envThreshold === "never"
      ? { ...policy, enabled: false }
      : { ...policy, enabled: true, commandThreshold: commandThresholdSchema.parse(envThreshold) };
  }
  return {
    policy,
    passwordSet: Boolean(process.env.VYNODEA_APPROVAL_SECRET || stored.passwordHash),
    onboardedAt: stored.onboardedAt,
    envManaged: { password: Boolean(process.env.VYNODEA_APPROVAL_SECRET), threshold: Boolean(envThreshold) }
  };
}

export function onboardingState(config: ApprovalSettingsConfig): OnboardingState {
  const settings = loadApprovalSettings(config);
  return {
    completed: Boolean(settings.onboardedAt && settings.passwordSet),
    completedAt: settings.onboardedAt,
    passwordSet: settings.passwordSet,
    policy: settings.policy
  };
}

export function verifyApprovalPassword(config: ApprovalSettingsConfig, password: string): boolean {
  const envSecret = process.env.VYNODEA_APPROVAL_SECRET;
  if (envSecret) return constantTimeEqual(password, envSecret);
  const hash = readStored(config).passwordHash;
  return hash ? verifyPasswordHash(password, hash) : false;
}

export function completeOnboarding(config: ApprovalSettingsConfig, input: { password: string; currentPassword?: string; policy: ApprovalPolicy }): OnboardingState {
  assertPasswordStrength(input.password);
  const stored = readStored(config);
  const envSecret = process.env.VYNODEA_APPROVAL_SECRET;
  if (envSecret) {
    if (!constantTimeEqual(input.password, envSecret)) throw new PolicyDeniedError("Password must match VYNODEA_APPROVAL_SECRET.");
  } else if (stored.passwordHash && !(input.currentPassword && verifyPasswordHash(input.currentPassword, stored.passwordHash))) {
    throw new PolicyDeniedError("Current approval password is incorrect.");
  }
  const now = new Date().toISOString();
  writeStored(config, {
    version: 2,
    passwordHash: envSecret ? stored.passwordHash : hashPassword(input.password),
    policy: approvalPolicySchema.parse(input.policy),
    onboardedAt: stored.onboardedAt ?? now,
    updatedAt: now
  });
  return onboardingState(config);
}

export function updateApprovalPolicy(config: ApprovalSettingsConfig, input: { currentPassword: string; newPassword?: string; policy: ApprovalPolicy }): OnboardingState {
  if (!verifyApprovalPassword(config, input.currentPassword)) throw new PolicyDeniedError("Current approval password is incorrect.");
  if (input.newPassword && process.env.VYNODEA_APPROVAL_SECRET) throw new PolicyDeniedError("The approval password is set by VYNODEA_APPROVAL_SECRET.");
  if (input.newPassword) assertPasswordStrength(input.newPassword);
  const stored = readStored(config);
  writeStored(config, {
    ...stored,
    passwordHash: input.newPassword ? hashPassword(input.newPassword) : stored.passwordHash,
    policy: approvalPolicySchema.parse(input.policy),
    updatedAt: new Date().toISOString()
  });
  return onboardingState(config);
}

function readStored(config: ApprovalSettingsConfig): StoredSettings {
  const file = approvalSettingsPath(config);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return defaultStored();
  }
  const cached = cache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.settings;
  const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  const current = storedSettingsSchema.safeParse(raw);
  const settings = current.success ? current.data : migrateLegacy(config, raw);
  cache.set(file, { mtimeMs: fs.statSync(file).mtimeMs, settings });
  return settings;
}

function migrateLegacy(config: ApprovalSettingsConfig, raw: unknown): StoredSettings {
  const legacy = legacySettingsSchema.safeParse(raw);
  if (!legacy.success) throw new Error(`Unreadable approval settings at ${approvalSettingsPath(config)}.`);
  const threshold = legacy.data.riskThreshold ?? legacy.data.approvalRiskThreshold;
  const policy: ApprovalPolicy = threshold === "never"
    ? { ...DEFAULT_APPROVAL_POLICY, enabled: false }
    : threshold ? { ...DEFAULT_APPROVAL_POLICY, commandThreshold: threshold } : DEFAULT_APPROVAL_POLICY;
  const migrated: StoredSettings = {
    version: 2,
    passwordHash: legacy.data.secret ? hashPassword(legacy.data.secret) : undefined,
    policy,
    updatedAt: new Date().toISOString()
  };
  writeStored(config, migrated);
  return migrated;
}

function defaultStored(): StoredSettings {
  return { version: 2, policy: DEFAULT_APPROVAL_POLICY, updatedAt: new Date(0).toISOString() };
}

function writeStored(config: ApprovalSettingsConfig, settings: StoredSettings): void {
  const file = approvalSettingsPath(config);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(storedSettingsSchema.parse(settings), null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  cache.delete(file);
}

function assertPasswordStrength(password: string): void {
  if (password.length < 8) throw new PolicyDeniedError("The approval password must be at least 8 characters.");
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

function verifyPasswordHash(password: string, encoded: string): boolean {
  const [scheme, n, r, p, salt, hash] = encoded.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const actual = crypto.scryptSync(password, Buffer.from(salt, "base64url"), expected.length, { N: Number(n), r: Number(r), p: Number(p) });
  return crypto.timingSafeEqual(actual, expected);
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = crypto.createHash("sha256").update(a).digest();
  const right = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(left, right);
}
