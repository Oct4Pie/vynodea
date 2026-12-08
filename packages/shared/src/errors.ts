// SPDX-License-Identifier: Apache-2.0
export class RuntimeError extends Error {
  constructor(
    message: string,
    readonly code = "RUNTIME_ERROR",
    readonly httpStatus = 500
  ) {
    super(message);
    this.name = "RuntimeError";
  }
}

export class PolicyDeniedError extends RuntimeError {
  constructor(message: string, code = "POLICY_DENIED") {
    super(message, code, 403);
    this.name = "PolicyDeniedError";
  }
}

export class NotFoundError extends RuntimeError {
  constructor(message: string) {
    super(message, "NOT_FOUND", 404);
    this.name = "NotFoundError";
  }
}

export class ValidationError extends RuntimeError {
  constructor(message: string) {
    super(message, "VALIDATION_ERROR", 400);
    this.name = "ValidationError";
  }
}

export class AuthError extends RuntimeError {
  constructor(message: string) {
    super(message, "AUTH_ERROR", 401);
    this.name = "AuthError";
  }
}

export class ConflictError extends RuntimeError {
  constructor(message: string) {
    super(message, "CONFLICT_ERROR", 409);
    this.name = "ConflictError";
  }
}

export class RateLimitError extends RuntimeError {
  constructor(message: string) {
    super(message, "RATE_LIMIT_ERROR", 429);
    this.name = "RateLimitError";
  }
}

export class MissingArgumentError extends RuntimeError {
  constructor(readonly argument: string) {
    super(`${argument} is required for this action.`, "MISSING_ARGUMENT", 400);
    this.name = "MissingArgumentError";
  }
}
