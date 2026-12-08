// SPDX-License-Identifier: Apache-2.0
import { hc } from "hono/client";
import { callRoute, type CallRouteInput, type ContractRoute } from "@vynodea/shared";
import type { ControlPlaneApi } from "../../../shared/api";

export const UNAUTHORIZED_EVENT = "vynodea:unauthorized";

// A 401 usually means the session ended, for example by signing out in another tab.
// The app listens for this event and checks the session again.
export const apiFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  if (response.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  return response;
};

export const api = hc<ControlPlaneApi>("/", { fetch: apiFetch });

export function call<R extends ContractRoute>(route: R, input: CallRouteInput<R>) {
  return callRoute(window.location.origin, route, { ...input, fetch: apiFetch });
}
