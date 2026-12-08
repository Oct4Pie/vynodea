// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from "node:async_hooks";

export type Actor =
  | { kind: "agent"; clientId?: string; sessionId?: string; agentId?: string; matchedRule?: string; bypass?: boolean; warnings?: string[] }
  | { kind: "operator"; matchedRule?: string; bypass?: boolean };

const storage = new AsyncLocalStorage<Actor>();

// Anything not explicitly marked as operator is treated as an agent, so approval gates fail closed.
export function currentActor(): Actor {
  return storage.getStore() ?? { kind: "agent" };
}

export function runAsOperator<T>(fn: () => T): T {
  return storage.run({ kind: "operator" }, fn);
}

export function runAsAgent<T>(actor: { clientId?: string; sessionId?: string; agentId?: string }, fn: () => T): T {
  return storage.run({ kind: "agent", ...actor }, fn);
}

// The audit log records the last permission rule that decided the current call.
export function noteMatchedRule(rule: string): void {
  const actor = storage.getStore();
  if (actor) actor.matchedRule = rule;
}

// Marks the call as one that skipped approvals because bypass is on.
export function noteBypass(): void {
  const actor = storage.getStore();
  if (actor) actor.bypass = true;
}

// Warnings for the agent that made the call, added to the tool response.
export function noteWarning(warning: string): void {
  const actor = storage.getStore();
  if (actor?.kind === "agent") (actor.warnings ??= []).push(warning);
}
