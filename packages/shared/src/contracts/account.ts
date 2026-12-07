// SPDX-License-Identifier: Apache-2.0
import { z } from "zod/v4";
import { defineRoute } from "./http.js";

// Dashboard hash routes opened from emailed links, e.g. https://vynodea.dev/#/reset-password?token=...
export const accountPagePaths = {
  resetPassword: "/reset-password",
  verifyEmail: "/verify-email"
} as const;

export function accountPageUrl(baseUrl: string, page: keyof typeof accountPagePaths, token: string): string {
  return `${baseUrl.replace(/\/$/, "")}/#${accountPagePaths[page]}?${new URLSearchParams({ token }).toString()}`;
}

// Bump when the terms change; users who accepted an older version see the notice again.
export const TERMS_VERSION = "2026-12-07";

export const legalPagePaths = {
  terms: "/terms",
  acceptableUse: "/acceptable-use",
  privacy: "/privacy"
} as const;

const okSchema = z.object({ ok: z.literal(true) });
const emailTokenSchema = z.string().min(16).max(256);

export const passwordResetRequestBodySchema = z.object({ email: z.string().trim().min(3).max(320) });
export const passwordResetCompleteBodySchema = z.object({ token: emailTokenSchema, password: z.string().min(1).max(1024) });
export const emailVerifyBodySchema = z.object({ token: emailTokenSchema });

export const accountRoutes = {
  passwordResetRequest: defineRoute({ method: "POST", path: "/api/auth/password-reset/request", body: passwordResetRequestBodySchema, response: okSchema }),
  passwordResetComplete: defineRoute({ method: "POST", path: "/api/auth/password-reset/complete", body: passwordResetCompleteBodySchema, response: okSchema }),
  verifyEmail: defineRoute({ method: "POST", path: "/api/auth/email/verify", body: emailVerifyBodySchema, response: okSchema }),
  resendVerification: defineRoute({ method: "POST", path: "/api/auth/email/resend", response: okSchema }),
  acceptTerms: defineRoute({ method: "POST", path: "/api/auth/terms/accept", response: okSchema })
} as const;
