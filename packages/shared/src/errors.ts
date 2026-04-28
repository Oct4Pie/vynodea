export class RuntimeError extends Error {
  constructor(
    message: string,
    readonly code = "RUNTIME_ERROR"
  ) {
    super(message);
    this.name = "RuntimeError";
  }
}

export class PolicyDeniedError extends RuntimeError {
  constructor(message: string) {
    super(message, "POLICY_DENIED");
    this.name = "PolicyDeniedError";
  }
}

export class NotFoundError extends RuntimeError {
  constructor(message: string) {
    super(message, "NOT_FOUND");
    this.name = "NotFoundError";
  }
}
