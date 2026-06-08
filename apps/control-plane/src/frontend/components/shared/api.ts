import { hc } from "hono/client";
import type { ControlPlaneApi } from "../../../shared/api";

export const api = hc<ControlPlaneApi>("/");
