// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from "node:async_hooks";

export type Actor =
  | { kind: "agent"; clientId?: string; sessionId?: string }
  | { kind: "operator" };

const storage = new AsyncLocalStorage<Actor>();

// Anything not explicitly marked as operator is treated as an agent, so approval gates fail closed.
export function currentActor(): Actor {
  return storage.getStore() ?? { kind: "agent" };
}

export function runAsOperator<T>(fn: () => T): T {
  return storage.run({ kind: "operator" }, fn);
}

export function runAsAgent<T>(actor: { clientId?: string; sessionId?: string }, fn: () => T): T {
  return storage.run({ kind: "agent", ...actor }, fn);
}
