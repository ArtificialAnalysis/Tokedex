import assert from "node:assert/strict";

import { createInMemoryContinuationLeaseStore } from "@tokedex/core/ir";
import { createEngine, FIDELITY_HEADER_REFUSAL } from "@tokedex/engine";

import { catalogueSlugs } from "../matrix/cells.ts";
import { readCatalogue } from "../config/catalogue.ts";
import { getInstalledRouterPlan } from "../../../packages/provider-runtime-assets/dist/trusted-composition.js";
import { replayProviderBindings } from "../mock/replay-bindings.ts";
import { PREFLIGHT_CHECKS, PREFLIGHT_CHECK_NAMES } from "./preflight-checks.ts";

/** The hosts a named-host record run gives credentials, comma-separated. */
const CREDENTIAL_HOSTS_ENV = "AA_ROUTER_INTEGRATION_CREDENTIAL_HOSTS";

/** The installed router dialects available under just the named hosts' credentials. */
function installedRouterAvailability(
  hosts: readonly string[],
): ReadonlyMap<string, boolean> {
  const plan = getInstalledRouterPlan();
  const named = new Set(hosts);
  const deployments = plan.input.deployments.filter((deployment) =>
    named.has(deployment.providerId),
  );
  const { environment } = replayProviderBindings(
    deployments,
    undefined,
    new Set(deployments.map((deployment) => deployment.deploymentId)),
  );
  const engine = createEngine({
    mode: "compiled",
    compiled: {
      input: plan.input,
      composition: plan.createComposition(),
      ports: {
        authentication: {
          isReady: ({ deployment }) => named.has(deployment.providerId),
          resolve: () => {
            throw new Error("named-host discovery opens no credentials");
          },
        },
        slotResolver: {
          resolve: (_identity, reference) => environment[reference.reference],
        },
        continuationStore: createInMemoryContinuationLeaseStore(),
      },
    },
  });
  return new Map(
    engine
      .modelGroups()
      .map((router) => [
        `${router.modelGroupId}\0${router.clientDialectId}`,
        router.available,
      ]),
  );
}

/** Public addresses a named-host run must discover, including routers whose strategy can rank a ready member. */
function credentialHostAddresses(
  authority: CompiledAuthorityDocument,
  hosts: readonly string[],
  routerAvailability: ReadonlyMap<string, boolean> = new Map(),
): ReadonlySet<string> {
  const named = new Set(hosts);
  const known = new Set(
    authority.deployments.map((deployment) => deployment.providerId),
  );
  const unknown = hosts.filter((host) => !known.has(host));
  if (unknown.length > 0)
    throw new Error(
      `${CREDENTIAL_HOSTS_ENV} names hosts with no deployment: ${JSON.stringify(unknown)}`,
    );
  const onNamedHost = new Set(
    authority.deploymentGroups
      .filter((group) =>
        group.deploymentIds.some((id) =>
          authority.deployments.some(
            (deployment) =>
              deployment.deploymentId === id &&
              named.has(deployment.providerId),
          ),
        ),
      )
      .map((group) => group.groupId),
  );
  const addresses = new Set<string>();
  for (const group of authority.deploymentGroups) {
    if (onNamedHost.has(group.groupId))
      addresses.add(`${group.publicModelId}\0${group.clientDialectId}`);
  }
  for (const modelGroup of authority.modelGroups ?? []) {
    for (const dialect of modelGroup.clientDialects) {
      if (
        routerAvailability.get(
          `${modelGroup.modelGroupId}\0${dialect.clientDialectId}`,
        ) !== false &&
        dialect.candidates.some(({ groupId }) => onNamedHost.has(groupId))
      )
        addresses.add(
          `${modelGroup.publicModelId}\0${dialect.clientDialectId}`,
        );
    }
  }
  return addresses;
}
import {
  CAPTURED_HEADER_PROFILES,
  PUBLIC_PROTOCOLS,
  captureRequest,
  endpointRequestHeaders,
  invalidBody,
  recordCheck,
} from "./probes.ts";
import {
  TARGET_PROTOCOLS,
  compiledAddress,
  directTargetSlug,
  verifiedLocalRouterTarget,
} from "./target.ts";
import {
  compiledRoute,
  clientDialectIdForProtocol,
} from "../targets/slug-bindings.ts";
import type {
  IntegrationTarget as IntegrationTargetType,
  AuthenticationEnvelope,
  RouterTarget,
  ProviderNativeTarget,
} from "./target.ts";
import type {
  Release,
  CompiledAuthority,
  CompiledDiscoveryRow,
  DiscoveryModel,
  ProbeResponse,
  FidelityHeaderFinding,
  RouterTarget as RouterTargetType,
  RouterPreflightAssertion,
  PreflightResult,
  RouterProbes,
  RouterPreflightState,
  PreflightCheck,
} from "./types.ts";
import type {
  SlugBinding,
  CompiledAuthorityDocument,
} from "../targets/slug-bindings.ts";
export type IntegrationTarget = Readonly<IntegrationTargetType>;

function requiredString(value: unknown, field: string): string {
  assert.equal(
    typeof value,
    "string",
    `reviewed compiled discovery row has no ${field}`,
  );
  if (typeof value !== "string") {
    throw new TypeError(`reviewed compiled discovery row has no ${field}`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function releaseFrom(value: unknown): Release | undefined {
  if (!isRecord(value)) return undefined;
  return {
    ...(typeof value.environment === "string"
      ? { environment: value.environment }
      : {}),
    ...(typeof value.commit_sha === "string"
      ? { commit_sha: value.commit_sha }
      : {}),
  };
}

function authenticationEnvelope(
  value: unknown,
  label: string,
): AuthenticationEnvelope {
  if (
    !isRecord(value) ||
    typeof value.status !== "number" ||
    !Number.isInteger(value.status)
  ) {
    throw new TypeError(`${label} has no integer HTTP status`);
  }
  return { code: value.code, status: value.status };
}

function routerTargetFrom(target: IntegrationTarget): RouterTarget {
  if (target.protocol !== "router" || target.kind !== "router") {
    throw new TypeError("router preflight requires a router target");
  }
  if (
    typeof target.baseUrl !== "string" ||
    typeof target.label !== "string" ||
    typeof target.source !== "string" ||
    typeof target.loopback !== "boolean" ||
    !isRecord(target.capabilities)
  ) {
    throw new TypeError("router target is missing required configuration");
  }
  const capabilities = target.capabilities;
  const discovery = capabilities.discovery;
  if (discovery !== "managed" && discovery !== "compiled") {
    throw new TypeError(
      `unsupported router discovery ${String(discovery)}; expected managed or compiled`,
    );
  }
  if (
    capabilities.modelsAuth !== "bearer" &&
    capabilities.modelsAuth !== "public"
  ) {
    throw new TypeError(
      "router target requires explicit model discovery authentication",
    );
  }
  if (
    discovery === "managed" &&
    capabilities.capabilitiesAuth !== "bearer" &&
    capabilities.capabilitiesAuth !== "public"
  ) {
    throw new TypeError(
      "managed discovery target requires explicit capabilities authentication",
    );
  }
  return {
    baseUrl: target.baseUrl,
    capabilities: {
      ...(discovery === "compiled"
        ? {}
        : {
            capabilitiesAuth:
              capabilities.capabilitiesAuth === "bearer" ? "bearer" : "public",
          }),
      discovery,
      malformedBearer: {
        hosted: authenticationEnvelope(
          isRecord(capabilities.malformedBearer)
            ? capabilities.malformedBearer.hosted
            : undefined,
          "router hosted malformed-bearer configuration",
        ),
        local: authenticationEnvelope(
          isRecord(capabilities.malformedBearer)
            ? capabilities.malformedBearer.local
            : undefined,
          "router local malformed-bearer configuration",
        ),
      },
      modelsAuth: capabilities.modelsAuth,
      unauthenticated: authenticationEnvelope(
        capabilities.unauthenticated,
        "router unauthenticated configuration",
      ),
    },
    ...(typeof target.expectedReleaseEnvironment === "string"
      ? { expectedReleaseEnvironment: target.expectedReleaseEnvironment }
      : {}),
    kind: "router",
    label: target.label,
    loopback: target.loopback,
    protocol: "router",
    ...(typeof target.reasoningEffort === "string"
      ? { reasoningEffort: target.reasoningEffort }
      : {}),
    source: target.source,
    gatewayVariant: target.gatewayVariant,
    ...(target.modelDiscoveryGrants === undefined
      ? {}
      : { modelDiscoveryGrants: target.modelDiscoveryGrants }),
  };
}

function compiledDiscoveryRows(authority: CompiledAuthority) {
  const groups = authority.deploymentGroups;
  assert.ok(
    Array.isArray(groups),
    "reviewed compiled authority has no deploymentGroups array",
  );
  const groupRows = groups
    .filter((group) => {
      assert.ok(
        group !== null && typeof group === "object",
        "reviewed compiled discovery group is not an object",
      );
      return group.enabled === true && group.discovery?.listed === true;
    })
    .map((group) => {
      const operation = group.operation;
      assert.ok(
        operation !== undefined,
        "reviewed compiled discovery group has no operation",
      );
      return {
        clientDialectId: requiredString(group.clientDialectId, "dialect"),
        model: requiredString(group.publicModelId, "model"),
      };
    });
  // A ModelGroup's candidates on a dialect share one projection contract, so
  // the first candidate's operation names the dialect.
  const modelGroupRows = (authority.modelGroups ?? [])
    .filter(
      (group) => group.enabled === true && group.discovery?.listed === true,
    )
    .flatMap((group) =>
      (group.clientDialects ?? []).map((dialect) => {
        const operation = groups.find(
          (candidate) => candidate.groupId === dialect.candidates?.[0]?.groupId,
        )?.operation;
        assert.ok(
          operation !== undefined,
          `reviewed compiled ModelGroup ${String(group.publicModelId)} has no candidate group on ${String(dialect.clientDialectId)}`,
        );
        return {
          clientDialectId: requiredString(dialect.clientDialectId, "dialect"),
          model: requiredString(group.publicModelId, "model"),
        };
      }),
    );
  const seen = new Set();
  const rows: CompiledDiscoveryRow[] = [...groupRows, ...modelGroupRows]
    .map((row) => {
      const key = JSON.stringify(row);
      assert.equal(
        seen.has(key),
        false,
        `reviewed compiled discovery contains duplicate ${key}`,
      );
      seen.add(key);
      return row;
    })
    .sort((left, right) =>
      JSON.stringify(left).localeCompare(JSON.stringify(right)),
    );
  assert.ok(
    rows.length > 0,
    "reviewed compiled authority has no enabled-and-listed public discovery rows",
  );
  return rows;
}

/**
 * Per-protocol availability of compiled bindings from `/v1/models`. The
 * gateway variants list only groups they can serve. The Worker's capabilities document
 * separately retains every reviewed row with explicit availability.
 */
function compiledAvailability(
  entries: readonly DiscoveryModel[],
  bindings: ReadonlyMap<string, SlugBinding>,
) {
  const listed = new Set(
    entries.flatMap((entry) => {
      const dialect = entry.client_dialect_id;
      return typeof entry.id === "string" &&
        typeof dialect === "string" &&
        entry.available !== false
        ? [`${entry.id}\0${dialect}`]
        : [];
    }),
  );
  const addresses = new Set<string>();
  for (const binding of bindings.values()) {
    if (binding.kind === "unbound") continue;
    for (const { id: protocol } of PUBLIC_PROTOCOLS) {
      if (
        listed.has(
          `${binding.requestModel}\0${clientDialectIdForProtocol(protocol)}`,
        )
      ) {
        addresses.add(compiledAddress(binding.slug, protocol));
      }
    }
  }
  return addresses;
}

/**
 * The window compiled authority seals for each bound model on each matrix
 * dialect, keyed `model\0dialect`; undefined where it seals none.
 */
function compiledSealedWindows(
  authority: CompiledAuthorityDocument,
  bindings: ReadonlyMap<string, SlugBinding>,
) {
  const windows = new Map<string, number | undefined>();
  for (const binding of bindings.values()) {
    if (binding.kind === "unbound") continue;
    for (const { id: protocol } of PUBLIC_PROTOCOLS) {
      const route = compiledRoute(authority, binding.requestModel, protocol);
      if (route === undefined) continue;
      windows.set(
        `${binding.requestModel}\0${clientDialectIdForProtocol(protocol)}`,
        route.contextWindowTokens,
      );
    }
  }
  return windows;
}

/**
 * Compaction metadata for compiled bindings: the Codex discovery row of the
 * model actually sent, and only where it advertises the sealed window. A
 * matrix slug's own row never sizes a stand-in.
 */
function compiledContextWindows(
  codexModels: readonly DiscoveryModel[],
  bindings: ReadonlyMap<string, SlugBinding>,
  sealedWindows: ReadonlyMap<string, number | undefined>,
) {
  const windows = new Map<string, number>();
  for (const binding of bindings.values()) {
    if (binding.kind === "unbound") continue;
    for (const { id: protocol } of PUBLIC_PROTOCOLS) {
      const dialect = clientDialectIdForProtocol(protocol);
      const sealed = sealedWindows.get(`${binding.requestModel}\0${dialect}`);
      const row = codexModels.find(
        (entry) =>
          entry.slug === binding.requestModel &&
          entry.client_dialect_id === dialect,
      );
      if (sealed !== undefined && row?.context_window === sealed) {
        windows.set(binding.slug, sealed);
      }
    }
  }
  return windows;
}

/** Provider scopes for compiled bindings: the providers their groups reach. */
function compiledProviderScopes(
  authority: CompiledAuthorityDocument,
  bindings: ReadonlyMap<string, SlugBinding>,
) {
  const scopes: Map<string, readonly string[]> = new Map();
  for (const binding of bindings.values()) {
    if (binding.kind === "unbound") continue;
    const providers = PUBLIC_PROTOCOLS.flatMap(
      ({ id }) =>
        compiledRoute(authority, binding.requestModel, id)?.deployments.map(
          (deployment) => deployment.providerId,
        ) ?? [],
    );
    scopes.set(binding.slug, Object.freeze([...new Set(providers)].sort()));
  }
  return scopes;
}

/**
 * Only the compiled lane's own refusal of the policy (its code and exact
 * message) is `honoured`, and only a refusal of the body without a word
 * about fidelity is `ignored`. Any other answer, such as the legacy lane's
 * `invalid_fidelity_policy`, whose message differs by a word, says nothing
 * about the compiled lane.
 */
function fidelityHeaderSupport(probe: ProbeResponse): FidelityHeaderFinding {
  if (probe.status !== 400) return "inconclusive";
  const error = probe.payload?.error;
  if (
    isRecord(error) &&
    error.code === "invalid_request" &&
    error.message === FIDELITY_HEADER_REFUSAL
  ) {
    return "honoured";
  }
  return /fidelity/iu.test(probe.responseText) ? "inconclusive" : "ignored";
}

/**
 * One finding from several probes: honoured only if every probe was,
 * ignored if any compiled lane read past the header, else inconclusive.
 */
function combinedFidelityFinding(
  findings: readonly FidelityHeaderFinding[],
): FidelityHeaderFinding {
  if (
    findings.length > 0 &&
    findings.every((finding) => finding === "honoured")
  ) {
    return "honoured";
  }
  return findings.includes("ignored") ? "ignored" : "inconclusive";
}

/**
 * The model the fidelity-header probe names: a reviewed compiled id on the
 * Chat dialect outside the matrix slug set. This checks a direct address
 * independently of the sealed aa/* addresses the matrix uses.
 */
function fidelityProbeModel(
  authority: CompiledAuthorityDocument,
  matrixSlugs: ReadonlySet<string>,
) {
  const dialect = clientDialectIdForProtocol("chat-completions");
  return authority.deploymentGroups
    .filter(
      (group) =>
        group.enabled &&
        group.discovery?.listed === true &&
        group.clientDialectId === dialect &&
        !matrixSlugs.has(group.publicModelId),
    )
    .map((group) => group.publicModelId)
    .sort()[0];
}

async function runRouterPreflight({
  target,
  apiKey,
  bindings: suppliedBindings = undefined,
  authority = undefined,
  slugs = undefined,
  preflightAssertions = PREFLIGHT_CHECKS,
  credentialHosts = undefined,
}: {
  target: RouterTargetType;
  apiKey: string;
  preflightAssertions?: readonly RouterPreflightAssertion[];
  bindings?: ReadonlyMap<string, SlugBinding>;
  authority?: CompiledAuthorityDocument;
  slugs?: readonly string[];
  credentialHosts?: readonly string[];
}): Promise<PreflightResult> {
  const { baseUrl } = target;
  const discovery = target.capabilities.discovery ?? "managed";
  const bindings = suppliedBindings;
  const compiledAuthority = authority ?? readCatalogue(undefined, "routes");
  const expectedSlugs = [...(slugs ?? (await catalogueSlugs()))].sort();
  // Compiled bindings probe a model the compiled lane serves, so every
  // envelope below comes from the dialect under test.
  const probeModel =
    [...(bindings?.values() ?? [])].flatMap((binding) =>
      binding.kind === "unbound" ? [] : [binding.requestModel],
    )[0] ?? expectedSlugs[0];
  const modelsDiscovery =
    target.capabilities.modelsAuth === "bearer"
      ? { headers: { authorization: `Bearer ${apiKey}` } }
      : {};
  const capabilitiesDiscovery =
    target.capabilities.capabilitiesAuth === "bearer"
      ? { headers: { authorization: `Bearer ${apiKey}` } }
      : {};
  const [health, ready, version, models, capabilities] = await Promise.all([
    captureRequest(`${baseUrl}/healthz`),
    captureRequest(`${baseUrl}/readyz`),
    captureRequest(`${baseUrl}/version`),
    captureRequest(`${baseUrl}/v1/models`, modelsDiscovery),
    discovery === "compiled"
      ? undefined
      : captureRequest(
          `${baseUrl}/v1/router/capabilities`,
          capabilitiesDiscovery,
        ),
  ]);
  const missingAuth = await captureRequest(`${baseUrl}/v1/responses`, {
    body: JSON.stringify(invalidBody("responses", probeModel)),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  const malformedAuth = await captureRequest(`${baseUrl}/v1/responses`, {
    body: JSON.stringify(invalidBody("responses", probeModel)),
    headers: {
      authorization: "Bearer integration-invalid",
      "content-type": "application/json",
    },
    method: "POST",
  });
  const protocolProbes = Object.fromEntries(
    await Promise.all(
      PUBLIC_PROTOCOLS.map(async ({ id, path }) => [
        id,
        await captureRequest(`${baseUrl}${path}`, {
          body: JSON.stringify(invalidBody(id, probeModel)),
          headers: {
            ...CAPTURED_HEADER_PROFILES[id],
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
            "x-tokedex-fidelity-policy": "strict",
          },
          method: "POST",
        }),
      ]),
    ),
  );
  // Both gateway variants parse fidelity before dispatch. Probe a direct address and
  // a matrix address so an aa/* binding cannot bypass the same admission.
  const fidelityModel =
    fidelityProbeModel(
      compiledAuthority as CompiledAuthorityDocument,
      new Set(expectedSlugs),
    ) ?? probeModel;
  const sealedModel = [...(bindings?.values() ?? [])].flatMap((binding) =>
    binding.kind === "sealed" ? [binding.requestModel] : [],
  )[0];
  const fidelityProbe = (model: string) =>
    captureRequest(`${baseUrl}/v1/chat/completions`, {
      body: JSON.stringify(invalidBody("chat-completions", model)),
      headers: {
        ...CAPTURED_HEADER_PROFILES["chat-completions"],
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "x-tokedex-fidelity-policy": "integration-invalid",
      },
      method: "POST",
    });
  const fidelityHeaderProbe = await fidelityProbe(fidelityModel);
  const sealedFidelityProbe =
    sealedModel === undefined || sealedModel === fidelityModel
      ? undefined
      : await fidelityProbe(sealedModel);
  const sealedWindows =
    bindings === undefined
      ? undefined
      : compiledSealedWindows(
          authority ?? (compiledAuthority as CompiledAuthorityDocument),
          bindings,
        );
  const probes: RouterProbes = {
    ...(bindings === undefined ? {} : { bindings }),
    ...(sealedWindows === undefined ? {} : { sealedWindows }),
    ...(capabilities === undefined ? {} : { capabilities }),
    compiledDiscoveryRows: compiledDiscoveryRows(compiledAuthority),
    discovery,
    health,
    malformedAuth,
    missingAuth,
    models,
    protocolProbes,
    ready,
    target,
    version,
  };
  const availableSlugs = new Set<string>();
  const state: RouterPreflightState = {
    availableSlugs,
    contextWindows: new Map(),
    ...(credentialHosts === undefined
      ? {}
      : {
          credentialHostAddresses: credentialHostAddresses(
            compiledAuthority,
            credentialHosts,
            installedRouterAvailability(credentialHosts),
          ),
        }),
    localTarget: verifiedLocalRouterTarget(
      {
        loopback: target.loopback,
        protocol: target.protocol,
        source: target.source,
      },
      releaseFrom(ready.payload?.release),
    ),
  };
  const checks: PreflightCheck[] = [];
  const errors: string[] = [];
  for (const { name, applies, assert: assertion } of preflightAssertions) {
    if (applies !== undefined && !applies(probes)) continue;
    recordCheck(checks, errors, name, () => assertion(probes, state));
  }
  const discovered = models.payload ?? {};

  return {
    checks,
    availableSlugs: state.availableSlugs,
    ...(bindings === undefined
      ? {}
      : {
          availableAddresses: compiledAvailability(
            Array.isArray(discovered.data) ? discovered.data : [],
            bindings,
          ),
        }),
    contextWindows:
      bindings === undefined || sealedWindows === undefined
        ? state.contextWindows
        : compiledContextWindows(
            Array.isArray(discovered.models) ? discovered.models : [],
            bindings,
            sealedWindows,
          ),
    errors,
    ...(fidelityHeaderProbe === undefined
      ? {}
      : {
          fidelityHeader: combinedFidelityFinding(
            [fidelityHeaderProbe, sealedFidelityProbe]
              .filter((probe) => probe !== undefined)
              .map(fidelityHeaderSupport),
          ),
        }),
    providerScopes:
      bindings === undefined
        ? new Map()
        : compiledProviderScopes(compiledAuthority, bindings),
    release: releaseFrom(ready.payload?.release),
    raw: {
      ...(capabilities === undefined ? {} : { capabilities }),
      ...(fidelityHeaderProbe === undefined
        ? {}
        : { fidelity_header_probe: fidelityHeaderProbe }),
      ...(sealedFidelityProbe === undefined
        ? {}
        : { fidelity_header_sealed_probe: sealedFidelityProbe }),
      health,
      malformed_authentication: malformedAuth,
      missing_authentication: missingAuth,
      models,
      ...(target.modelDiscoveryGrants === undefined
        ? {}
        : { model_discovery_grants: target.modelDiscoveryGrants }),
      protocol_probes: protocolProbes,
      ready,
      version,
    },
  };
}

function directTargetPreflight(
  target: Readonly<ProviderNativeTarget>,
): PreflightResult {
  const checks: PreflightCheck[] = [];
  const errors: string[] = [];
  const model = typeof target.model === "string" ? target.model : "";
  recordCheck(checks, errors, "target configuration", () => {
    assert.equal(target.kind, "provider-native");
    assert.ok(TARGET_PROTOCOLS.has(target.protocol));
    assert.notEqual(target.protocol, "router");
    assert.equal(typeof target.model, "string");
    assert.ok(model.length > 0);
  });
  const slug = directTargetSlug(target.protocol);
  return {
    availableSlugs: new Set([slug]),
    checks,
    contextWindows: new Map(),
    errors,
    providerScopes: new Map([[slug, [target.label]]]),
    release: undefined,
    raw: {
      models: {
        headers: {},
        responseText: JSON.stringify({
          model,
          protocol: target.protocol,
          target: target.label,
        }),
        status: 0,
      },
    },
  };
}

async function runPreflight({
  target,
  apiKey,
  bindings = undefined,
  authority = undefined,
  slugs = undefined,
  preflightAssertions = PREFLIGHT_CHECKS,
  credentialHosts = undefined,
}: {
  target: IntegrationTarget;
  apiKey: string;
  preflightAssertions?: readonly RouterPreflightAssertion[];
  bindings?: ReadonlyMap<string, SlugBinding>;
  authority?: CompiledAuthorityDocument;
  slugs?: readonly string[];
  credentialHosts?: readonly string[];
}): Promise<PreflightResult> {
  return target.protocol === "router"
    ? runRouterPreflight({
        target: routerTargetFrom(target),
        apiKey,
        bindings,
        authority,
        slugs,
        preflightAssertions,
        ...(credentialHosts === undefined ? {} : { credentialHosts }),
      })
    : directTargetPreflight(target);
}

export {
  CREDENTIAL_HOSTS_ENV,
  compiledDiscoveryRows,
  credentialHostAddresses,
  installedRouterAvailability,
  PREFLIGHT_CHECK_NAMES,
  PUBLIC_PROTOCOLS,
  endpointRequestHeaders,
  combinedFidelityFinding,
  fidelityHeaderSupport,
  fidelityProbeModel,
  compiledProviderScopes,
  runPreflight,
};
