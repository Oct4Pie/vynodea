// SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { policyKey, sealMatches, sealOf } from "./policySeal.js";
import {
  DEFAULT_APPROVAL_POLICY,
  PolicyDeniedError,
  approvalPolicyPresets,
  approvalPolicySchema,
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
  updatedAt: z.string(),
  seal: z.string().optional()
});

type StoredSettings = z.infer<typeof storedSettingsSchema> & { tampered?: boolean };

export interface ApprovalSettings {
  policy: ApprovalPolicy;
  passwordSet: boolean;
  onboardedAt?: string;
  // The file didn't match its signature, so the strict preset applies and nobody can answer approvals until `vynodea onboard`.
  tampered: boolean;
}

const cache = new Map<string, { mtimeMs: number; settings: StoredSettings }>();

export function approvalSettingsPath(config: ApprovalSettingsConfig): string {
  return config.approvalSecretPath ?? path.join(config.dataDir, "approval.json");
}

export function loadApprovalSettings(config: ApprovalSettingsConfig): ApprovalSettings {
  const stored = readStored(config);
  return {
    policy: stored.policy,
    passwordSet: Boolean(process.env.VYNODEA_APPROVAL_SECRET || stored.passwordHash),
    onboardedAt: stored.onboardedAt,
    tampered: Boolean(stored.tampered)
  };
}

export function onboardingState(config: ApprovalSettingsConfig): OnboardingState {
  const settings = loadApprovalSettings(config);
  return {
    completed: Boolean(settings.onboardedAt),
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

// Passes when no password is set, otherwise checks it. Tampered settings lost their hash, so they never pass.
export function assertApprovalPassword(config: ApprovalSettingsConfig, password: string | undefined): void {
  const settings = loadApprovalSettings(config);
  if (settings.tampered) throw new PolicyDeniedError("Approval settings were changed outside Vynodea. Run `vynodea onboard` again first.");
  if (settings.passwordSet && !(password && verifyApprovalPassword(config, password))) throw new PolicyDeniedError("Incorrect approval password.");
}

export function completeOnboarding(config: ApprovalSettingsConfig, input: { password?: string; currentPassword?: string; policy: ApprovalPolicy }): OnboardingState {
  if (input.password) assertPasswordStrength(input.password);
  const stored = readStored(config);
  const envSecret = process.env.VYNODEA_APPROVAL_SECRET;
  if (envSecret) {
    if (!input.password || !constantTimeEqual(input.password, envSecret)) throw new PolicyDeniedError("Password must match VYNODEA_APPROVAL_SECRET.");
  } else if (stored.passwordHash && !(input.currentPassword && verifyPasswordHash(input.currentPassword, stored.passwordHash))) {
    throw new PolicyDeniedError("Current approval password is incorrect.");
  }
  const now = new Date().toISOString();
  writeStored(config, {
    version: 2,
    passwordHash: envSecret ? stored.passwordHash : input.password ? hashPassword(input.password) : undefined,
    policy: approvalPolicySchema.parse(input.policy),
    onboardedAt: stored.onboardedAt ?? now,
    updatedAt: now
  });
  return onboardingState(config);
}

export function updateApprovalPolicy(
  config: ApprovalSettingsConfig,
  input: { currentPassword?: string; newPassword?: string; removePassword?: boolean; policy: ApprovalPolicy }
): OnboardingState {
  assertApprovalPassword(config, input.currentPassword);
  if ((input.newPassword || input.removePassword) && process.env.VYNODEA_APPROVAL_SECRET) throw new PolicyDeniedError("The approval password is set by VYNODEA_APPROVAL_SECRET.");
  if (input.newPassword) assertPasswordStrength(input.newPassword);
  const stored = readStored(config);
  writeStored(config, {
    ...stored,
    passwordHash: input.removePassword ? undefined : input.newPassword ? hashPassword(input.newPassword) : stored.passwordHash,
    policy: approvalPolicySchema.parse(input.policy),
    updatedAt: new Date().toISOString()
  });
  return onboardingState(config);
}

function readStored(config: ApprovalSettingsConfig): StoredSettings {
  // Load the key first: making it signs a settings file from before signing existed.
  const { key } = policyKey(config.dataDir);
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
  const parsed = storedSettingsSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Unreadable approval settings at ${file}.`);
  // The seal covers the file as written, so files with fields that were since removed still verify.
  const { seal: _seal, ...body } = Object(raw);
  const settings: StoredSettings = sealMatches(key, body, parsed.data.seal)
    ? parsed.data
    : { version: 2, policy: approvalPolicyPresets.strict, updatedAt: parsed.data.updatedAt, tampered: true };
  cache.set(file, { mtimeMs: fs.statSync(file).mtimeMs, settings });
  return settings;
}

function defaultStored(): StoredSettings {
  return { version: 2, policy: DEFAULT_APPROVAL_POLICY, updatedAt: new Date(0).toISOString() };
}

function writeStored(config: ApprovalSettingsConfig, settings: StoredSettings): void {
  const file = approvalSettingsPath(config);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const { seal: _seal, tampered: _tampered, ...body } = settings;
  const sealed = { ...storedSettingsSchema.parse(body), seal: sealOf(policyKey(config.dataDir).key, storedSettingsSchema.parse(body)) };
  fs.writeFileSync(tmp, `${JSON.stringify(sealed, null, 2)}\n`, { mode: 0o600 });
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
