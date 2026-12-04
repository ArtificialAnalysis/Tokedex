import { catalogueSlugs, hostDirectMatrixSlugs } from "../matrix/cells.ts";
import { compiledAddress } from "../run/target.ts";
import { TARGET_CAPABILITIES } from "../targets/capabilities.ts";
import {
  CLIENT_DIALECT_IDS_BY_PROTOCOL,
  readCompiledAuthority,
  slugBindings,
  type CompiledAuthorityDocument,
} from "../targets/slug-bindings.ts";

export const AUTHORITY = await readCompiledAuthority();
export const BINDINGS = slugBindings(
  "compiled-authority",
  await catalogueSlugs(),
  AUTHORITY,
);
export const RELEASE = { commit_sha: "a".repeat(40), environment: "local" };
export const KEY = "local-compiled-master-key";

export function nodeDiscoveryRows(
  authority: CompiledAuthorityDocument = AUTHORITY,
) {
  return [
    ...authority.deploymentGroups
      .filter((group) => group.enabled && group.discovery?.listed)
      .map((group) => ({
        id: group.publicModelId,
        object: "model",
        client_dialect_id: group.operation.clientDialectId,
      })),
    ...(authority.modelGroups ?? [])
      .filter((group) => group.enabled && group.discovery?.listed)
      .flatMap((group) =>
        group.clientDialects.map((dialect) => ({
          id: group.publicModelId,
          object: "model",
          client_dialect_id: dialect.clientDialectId,
        })),
      ),
  ];
}

export function listedHostDirectAddresses(
  authority: CompiledAuthorityDocument,
) {
  const direct = new Set(Object.values(hostDirectMatrixSlugs()).flat());
  const listed = nodeDiscoveryRows(authority).filter((row) =>
    direct.has(row.id),
  );
  return Object.entries(CLIENT_DIALECT_IDS_BY_PROTOCOL).flatMap(
    ([protocol, dialect]) =>
      listed
        .filter((row) => row.client_dialect_id === dialect)
        .map((row) => compiledAddress(row.id, protocol)),
  );
}

export function sealedGroupWindow(
  model: unknown,
  dialect: unknown,
  authority = AUTHORITY,
) {
  const modelGroupDialect = authority.modelGroups
    ?.find((group) => group.publicModelId === model)
    ?.clientDialects.find((candidate) => candidate.clientDialectId === dialect);
  if (modelGroupDialect !== undefined)
    return modelGroupDialect.contextWindowTokens;
  const group = authority.deploymentGroups.find(
    (candidate) =>
      candidate.publicModelId === model &&
      candidate.clientDialectId === dialect,
  );
  const windows = (group?.deploymentIds ?? []).map(
    (id) =>
      authority.deployments.find((deployment) => deployment.deploymentId === id)
        ?.limits?.contextWindowTokens,
  );
  return windows.length > 0 &&
    windows.every((window) => typeof window === "number")
    ? Math.max(...(windows as number[]))
    : undefined;
}

export function codexDiscoveryRows(
  data: Record<string, unknown>[],
  authority = AUTHORITY,
) {
  return data.map((row) => {
    const window = sealedGroupWindow(row.id, row.client_dialect_id, authority);
    return {
      available: true,
      description: "AA Router compiled model",
      client_dialect_id: row.client_dialect_id,
      display_name: row.id,
      slug: row.id,
      supported_in_api: true,
      visibility: "list",
      ...(window === undefined
        ? {}
        : {
            auto_compact_token_limit: Math.floor((window * 55) / 100),
            context_window: window,
            max_context_window: window,
          }),
    };
  });
}

export function stubGateway(
  data: Record<string, unknown>[],
  probedModels: unknown[],
  requested: string[],
  service = "tokedex",
) {
  return async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    requested.push(url.pathname);
    if (init.method === "POST") {
      probedModels.push(JSON.parse(String(init.body)).model);
      if (!new Headers(init.headers).has("authorization")) {
        return Response.json(
          { error: { code: "invalid_api_key" } },
          { status: 401 },
        );
      }
      if (new Headers(init.headers).get("authorization") !== `Bearer ${KEY}`) {
        return Response.json(
          { error: { code: "invalid_api_key" } },
          { status: 401 },
        );
      }
      return Response.json(
        {
          error: { code: "invalid_request", type: "invalid_request_error" },
          ...(url.pathname.endsWith("/v1/messages") ? { type: "error" } : {}),
        },
        { status: 400 },
      );
    }
    if (url.pathname === "/healthz")
      return Response.json({ ok: true, service });
    if (url.pathname === "/readyz")
      return Response.json({ ok: true, release: RELEASE });
    if (url.pathname === "/version") return Response.json({ release: RELEASE });
    if (url.pathname === "/v1/models")
      return Response.json({
        data,
        models: codexDiscoveryRows(data),
        object: "list",
      });
    return new Response("404 Not Found", { status: 404 });
  };
}

export const COMPILED_TARGET = {
  baseUrl: "http://127.0.0.1:4999",
  capabilities: TARGET_CAPABILITIES["gateway-compiled"],
  expectedReleaseEnvironment: "local",
  kind: "router" as const,
  label: "gateway-compiled",
  loopback: true,
  protocol: "router" as const,
  source: "configured",
  gatewayVariant: "gateway-compiled" as const,
};
