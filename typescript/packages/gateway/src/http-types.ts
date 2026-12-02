/**
 * Workspace-only wire types, emitted by the ordinary declaration build and
 * resolved through the workspace compiler paths. Not a published subpath or
 * runtime entrypoint. Only successful handler replies are described here,
 * not gate/error responses. A body-format null sentinel means no response body,
 * not a JSON null value.
 */
import type { Hono } from 'hono';
import type { createAccessControlApi } from './access/control-api.js';
import type { createAuthPlane } from './access/identity/auth-routes.js';
import type { createCliSignIn } from './access/identity/cli-sign-in.js';
import type { AUTH_PREFIX, DEFAULT_CONTROL_PREFIX } from './control-plane/assemble.js';
import type { CONTROL_API_VERSION_PREFIX, createControlPlaneApp, registerControlStatusRoute } from './control-plane/router.js';
import type { OperatorQualification } from './compiled/operator/qualification-state.js';

/** Closed qualification failure vocabulary; no runtime gateway dependency. */
export type QualificationFailure = NonNullable<OperatorQualification['failure']>;

type Intersect<Union> = (Union extends unknown ? (value: Union) => void : never) extends (value: infer Result) => void ? Result : never;

// Reader nulls mean absent URL parameters. Unknown names are tolerated by the
// parser; this describes first-value fields, not repeated-parameter transport.
type WireQuery<Fields> = { [Field in keyof Fields]?: Exclude<Fields[Field], null> } & Record<string, string | undefined>;

// Read Hono's schema from the return of the actual registration, not the
// mutable app variable (which cannot accumulate registration inference).
type Registered<Registration, Prefix extends string> = Registration extends { route: Hono<infer _Env, infer Schema, infer _Base> }
  ? {
    [Path in keyof Schema]: {
      [Method in keyof Schema[Path] as Method extends `$${infer Verb}` ? `${Uppercase<Verb>} ${Prefix}${Path & string}` : never]: Schema[Path][Method] & {
        requestBody: Registration extends { parseBody: (...args: never[]) => infer Body } ? Body : never;
        requestQuery: Registration extends { readQuery: (...args: never[]) => infer Query } ? WireQuery<Query> : never;
      };
    };
  }[keyof Schema]
  : never;

type Mounted<Registrations, Prefix extends string> = Intersect<Registered<Registrations[keyof Registrations], Prefix>>;

/** Workspace pilot contracts derived from live registrations, parsers and replies. */
export type HttpRoutes =
  & Mounted<ReturnType<typeof createAccessControlApi>['httpRoutes'], `${typeof DEFAULT_CONTROL_PREFIX}${typeof CONTROL_API_VERSION_PREFIX}`>
  & Mounted<ReturnType<ReturnType<typeof createCliSignIn>['register']>, `${typeof DEFAULT_CONTROL_PREFIX}${typeof CONTROL_API_VERSION_PREFIX}`>
  & Mounted<ReturnType<typeof createAuthPlane>['httpRoutes'], typeof AUTH_PREFIX>
  & Mounted<ReturnType<typeof createControlPlaneApp>['httpRoutes'], typeof DEFAULT_CONTROL_PREFIX>
  & Mounted<ReturnType<typeof registerControlStatusRoute>, typeof DEFAULT_CONTROL_PREFIX>;

/** Method and default-mount path identities of the migrated routes only. */
export type HttpRoute = keyof HttpRoutes;

/** Accepted JSON body; `never` for routes with no JSON body parser. */
export type HttpRequestBody<Route extends HttpRoute> = HttpRoutes[Route]['requestBody'];

/** Described first-value query strings, before normalization; never when no reader is captured. */
export type HttpRequestQuery<Route extends HttpRoute> = HttpRoutes[Route]['requestQuery'];

/** Required path fields inferred by Hono from registration literals; never without parameters. */
export type HttpRequestParams<Route extends HttpRoute> = Route extends unknown
  ? HttpRoutes[Route]['input'] extends { param: infer Params } ? Params : never
  : never;

/** Successful handler body, or null for a bodyless reply; JSON dates stay wire strings. */
export type HttpResponseBody<Route extends HttpRoute> = HttpRoutes[Route]['output'];

/** Successful status codes inferred from the registered reply builders. */
export type HttpResponseStatus<Route extends HttpRoute> = HttpRoutes[Route]['status'];

/** Reply format inferred from the actual builder; 'body' with null denotes no body. */
export type HttpResponseFormat<Route extends HttpRoute> = HttpRoutes[Route]['outputFormat'];
