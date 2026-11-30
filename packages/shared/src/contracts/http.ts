// SPDX-License-Identifier: Apache-2.0
import { z } from "zod/v4";

export type HttpMethod = "GET" | "POST";

export interface ContractRoute<
  Path extends string = string,
  Method extends HttpMethod = HttpMethod,
  Response extends z.ZodType = z.ZodType,
  Body extends z.ZodType | undefined = z.ZodType | undefined,
  Query extends z.ZodType | undefined = z.ZodType | undefined
> {
  readonly method: Method;
  readonly path: Path;
  readonly response: Response;
  readonly body: Body;
  readonly query: Query;
}

export function defineRoute<
  const Path extends string,
  const Method extends HttpMethod,
  Response extends z.ZodType,
  Body extends z.ZodType | undefined = undefined,
  Query extends z.ZodType | undefined = undefined
>(route: { method: Method; path: Path; response: Response; body?: Body; query?: Query }): ContractRoute<Path, Method, Response, Body, Query> {
  return { ...route, body: route.body as Body, query: route.query as Query };
}

type PathParamNames<P extends string> = P extends `${string}:${infer Name}/${infer Rest}`
  ? Name | PathParamNames<`/${Rest}`>
  : P extends `${string}:${infer Name}`
    ? Name
    : never;

export type PathParams<P extends string> = { [K in PathParamNames<P>]: string };

export function buildPath<P extends string>(path: P, params: PathParams<P>): string {
  const values: Record<string, string> = params;
  return path.replace(/:([A-Za-z0-9_]+)/g, (_match, name: string) => {
    const value = values[name];
    if (!value) throw new Error(`Missing path parameter ${name} for ${path}.`);
    return encodeURIComponent(value);
  });
}

export const apiErrorSchema = z.object({ error: z.string() });

export class ContractHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly route: string,
    // False when the body was not a JSON `{ error }`, e.g. a proxy page or an unknown route on an older server.
    readonly apiError: boolean
  ) {
    super(message);
    this.name = "ContractHttpError";
  }
}

export class ContractResponseError extends Error {
  constructor(
    readonly route: string,
    message: string
  ) {
    super(message);
    this.name = "ContractResponseError";
  }
}

export type RouteResponse<R extends ContractRoute> = z.output<R["response"]>;
export type RouteBody<R extends ContractRoute> = R["body"] extends z.ZodType ? z.output<R["body"]> : never;
export type RouteQuery<R extends ContractRoute> = R["query"] extends z.ZodType ? z.output<R["query"]> : never;

export class ContractRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContractRequestError";
  }
}

export function parseRouteBody<R extends ContractRoute>(route: R, value: unknown): RouteBody<R> {
  if (!route.body) throw new ContractRequestError(`${route.method} ${route.path} does not take a body.`);
  const parsed = route.body.safeParse(value);
  if (!parsed.success) throw new ContractRequestError(z.prettifyError(parsed.error));
  return parsed.data as RouteBody<R>;
}

export function parseRouteQuery<R extends ContractRoute>(route: R, value: Record<string, string | undefined>): RouteQuery<R> {
  if (!route.query) throw new ContractRequestError(`${route.method} ${route.path} does not take a query.`);
  const parsed = route.query.safeParse(value);
  if (!parsed.success) throw new ContractRequestError(z.prettifyError(parsed.error));
  return parsed.data as RouteQuery<R>;
}

// Servers call this before responding so a handler cannot drift from the contract.
export function routeResponse<R extends ContractRoute>(route: R, value: RouteResponse<R>): RouteResponse<R> {
  return route.response.parse(value) as RouteResponse<R>;
}

type ParamsInput<R extends ContractRoute> = keyof PathParams<R["path"]> extends never ? { params?: undefined } : { params: PathParams<R["path"]> };
type BodyInput<R extends ContractRoute> = R["body"] extends z.ZodType ? { body: z.input<R["body"]> } : { body?: undefined };
type QueryInput<R extends ContractRoute> = R["query"] extends z.ZodType ? { query?: z.input<R["query"]> } : { query?: undefined };

export type CallRouteInput<R extends ContractRoute> = ParamsInput<R> &
  BodyInput<R> &
  QueryInput<R> & {
    bearer?: string;
    signal?: AbortSignal;
    fetch?: typeof fetch;
  };

export function routeUrl<R extends ContractRoute>(baseUrl: string, route: R, input: { params?: PathParams<R["path"]>; query?: Record<string, unknown> }): URL {
  const pathname = input.params ? buildPath(route.path, input.params) : route.path;
  const url = new URL(pathname, baseUrl);
  if (input.query) {
    const query = route.query ? z.record(z.string(), z.unknown()).parse(route.query.parse(input.query)) : input.query;
    for (const [key, value] of Object.entries(query)) {
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") url.searchParams.set(key, String(value));
    }
  }
  return url;
}

export async function callRoute<R extends ContractRoute>(baseUrl: string, route: R, input: CallRouteInput<R>): Promise<z.output<R["response"]>> {
  const label = `${route.method} ${route.path}`;
  const url = routeUrl(baseUrl, route, {
    params: input.params,
    query: input.query as Record<string, unknown> | undefined
  });
  const headers = new Headers({ accept: "application/json" });
  if (input.bearer) headers.set("authorization", `Bearer ${input.bearer}`);
  let body: string | undefined;
  if (route.body) {
    body = JSON.stringify(route.body.parse(input.body));
    headers.set("content-type", "application/json");
  }
  const response = await (input.fetch ?? fetch)(url, { method: route.method, headers, body, signal: input.signal });
  const text = await response.text();
  const json = parseJsonText(text);
  if (!response.ok) {
    const error = apiErrorSchema.safeParse(json);
    const detail = error.success ? error.data.error : text ? text.replace(/\s+/g, " ").trim().slice(0, 200) : `HTTP ${response.status}`;
    throw new ContractHttpError(response.status, detail, label, error.success);
  }
  const parsed = route.response.safeParse(json);
  if (!parsed.success) {
    throw new ContractResponseError(label, `Unexpected response from ${label}: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data as z.output<R["response"]>;
}

function parseJsonText(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
