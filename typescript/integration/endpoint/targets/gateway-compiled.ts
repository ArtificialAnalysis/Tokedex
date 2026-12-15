import { randomBytes } from "node:crypto";

import { serve } from "@hono/node-server";
import {
  createHealthTracker,
  resolveCompiledEndpoint,
  type CompiledBindingIdentity,
  type CompiledAuthenticationResolver,
} from "@tokedex/engine";
import {
  LOCAL_PLACEHOLDER,
  LOCAL_PLACEHOLDER_ACCESS_KEY_ID,
  PROVIDER_WIRES,
  pathTagPrefix,
} from "@tokedex/llm-replay";
import { companionReferences } from "@tokedex/core/provider-utils";
import { resolveAuthProfile } from "../../../packages/provider-runtime-assets/dist/trusted-composition.js";

import { agentCharge } from "../run/agent-cost.ts";
import { replayProviderBindings } from "../mock/replay-bindings.ts";
import { replayUnready } from "./compiled-route.ts";
import {
  admissionRecordFromGatewayEntry,
  appendAdmissionRecord,
} from "../run/model-group-admissions.ts";
import { mintDeveloperBearer } from "./bearer.ts";
import { assertGatewayDistCurrent } from "./gateway-build.ts";
import { closeServer } from "./http.ts";
import type { createInstalledCompiledGatewayAuthority as createInstalledCompiledGatewayAuthorityType } from "./compiled-gateway-dist.ts";
import type { TargetOptions } from "./types.ts";

const VERIFIER_ROOT_ENV = "TOKEDEX_VERIFIER_ROOT";
const FRONTED_ORIGINS: ReadonlySet<string> = new Set(
  PROVIDER_WIRES.filter((entry) => !entry.upstreamBase.includes("{")).map(
    (entry) => new URL(entry.upstreamBase).origin,
  ),
);

type Authority = ReturnType<
  typeof createInstalledCompiledGatewayAuthorityType
>["authority"];
type ProviderDescriptors = Readonly<
  Record<
    string,
    { defaultEnvVar?: string; defaultEnvVarAliases?: readonly string[] }
  >
>;

// A fault run's credential names its deployment, percent-encoded, after the
// placeholder; the fetch seam lifts the name into a `_deployment` tag and
// restores the placeholder. Only the fault scope tags, and it never records.
const DEPLOYMENT_CREDENTIAL = new RegExp(
  `^(.*${LOCAL_PLACEHOLDER})~([A-Za-z0-9._%-]+)$`,
  "u",
);
const CREDENTIAL_HEADERS = Object.freeze([
  "authorization",
  "x-api-key",
  "x-goog-api-key",
]);

/**
 * The gateway resolves one credential per deployment, so it is the
 * one place a deployment's id can join its provider request: members that
 * serve one model otherwise send identical requests.
 */
function deploymentNamingResolver(
  resolver: CompiledAuthenticationResolver,
): CompiledAuthenticationResolver {
  return {
    ...resolver,
    resolve: (input, operation) => {
      const authorize = resolver.resolve(input, operation);
      return async (request, context) => {
        const headers = { ...(await authorize(request, context)) };
        for (const name of Object.keys(headers))
          if (CREDENTIAL_HEADERS.includes(name.toLowerCase()))
            headers[name] =
              `${headers[name]}~${encodeURIComponent(input.deployment.deploymentId)}`;
        return headers;
      };
    },
  };
}

/**
 * In proxy mode a member whose profile exchanges its key for an access token
 * (Vertex's service account) presents the placeholder bearer token instead:
 * the recording proxy exchanges its own key and re-authorizes the forwarded
 * request, so the gateway's placeholder credential is never parsed as a key
 * or sent to a token endpoint. Every other member authorizes as it serves.
 */
export function placeholderTokenResolver(
  resolver: CompiledAuthenticationResolver,
): CompiledAuthenticationResolver {
  return {
    ...resolver,
    resolve: (input, operation) => {
      if (resolveAuthProfile(operation).type !== "oauth2-jwt-bearer")
        return resolver.resolve(input, operation);
      return async (request) => {
        const headers = { ...request.headers };
        for (const name of Object.keys(headers))
          if (name.toLowerCase() === "authorization") delete headers[name];
        return { ...headers, authorization: `Bearer ${LOCAL_PLACEHOLDER}` };
      };
    },
  };
}

function liftDeploymentName(headers: Headers) {
  let deployment: string | undefined;
  for (const name of CREDENTIAL_HEADERS) {
    const matched = DEPLOYMENT_CREDENTIAL.exec(headers.get(name) ?? "");
    if (matched === null) continue;
    headers.set(name, matched[1] ?? "");
    deployment = decodeURIComponent(matched[2]!);
  }
  return deployment;
}

/**
 * Compiled deployments carry no per-deployment base URL: the provider origin
 * is sealed authority. Provider traffic reaches the loopback double through
 * the gateway's fetch seam instead, keeping each native path and query behind
 * an `_upstream` tag naming the host it was bound for and, with
 * `tagDeployments`, a `_deployment` tag naming the member that sent it. An
 * origin the double does not front is refused rather than sent upstream.
 */
function loopbackProviderFetch(
  proxyOrigin: string,
  raw: typeof fetch = fetch,
  {
    tagDeployments = false,
    observe,
    origins = FRONTED_ORIGINS,
  }: {
    tagDeployments?: boolean;
    observe?: (value: { host: string; pathname: string }) => void;
    origins?: ReadonlySet<string>;
  } = {},
): typeof fetch {
  return async (input, init) => {
    const source = new URL(
      input instanceof Request ? input.url : String(input),
    );
    if (!origins.has(source.origin)) {
      throw new Error(`no loopback provider double fronts ${source.origin}`);
    }
    observe?.({ host: source.host, pathname: source.pathname });
    if (!tagDeployments) {
      const target = new URL(
        `${pathTagPrefix({ upstreamHost: source.host })}${source.pathname}${source.search}`,
        proxyOrigin,
      );
      return input instanceof Request
        ? raw(new Request(target, input), init)
        : raw(target, init);
    }
    const request = new Request(input, init);
    const headers = new Headers(request.headers);
    const deployment = liftDeploymentName(headers);
    if (deployment === undefined) {
      throw new Error(
        `a deployment-tagged run sent ${source.origin} a request whose credential names no deployment`,
      );
    }
    const target = new URL(
      `${pathTagPrefix({ deployment, upstreamHost: source.host })}${source.pathname}${source.search}`,
      proxyOrigin,
    );
    return raw(target, {
      body: request.body === null ? null : await request.arrayBuffer(),
      headers,
      method: request.method,
      signal: request.signal,
    });
  };
}

/**
 * The environment names the installed authority's credentials may be held
 * under: each environment reference, plus the provider's documented alias
 * when the reference is that provider's default name.
 */
function authorityCredentialNames(
  authority: Authority,
  descriptors: ProviderDescriptors,
  hosts: readonly string[] | undefined = undefined,
  replay = false,
  ready: ReadonlySet<string> = new Set(),
) {
  const names = new Set<string>();
  // Validated by the installed authority before it is returned.
  const { deployments } = authority.input as {
    deployments: {
      deploymentId: string;
      providerId: string;
      credentialResolverRef: { kind: string; reference: string };
      operations?: { authProfile?: { type: string } }[];
    }[];
  };
  for (const deployment of deployments) {
    const reference = deployment.credentialResolverRef;
    if (reference.kind !== "environment") continue;
    if (replay && replayUnready(deployment, ready)) continue;
    if (hosts !== undefined && !hosts.includes(deployment.providerId)) continue;
    names.add(reference.reference);
    const descriptor = descriptors[deployment.providerId];
    if (descriptor?.defaultEnvVar === reference.reference) {
      for (const alias of descriptor.defaultEnvVarAliases ?? []) {
        names.add(alias);
      }
    }
  }
  return [...names].sort();
}

function tokenEndpoints(authority: Authority) {
  const { deployments } = authority.input as {
    deployments: { operations?: Parameters<typeof resolveAuthProfile>[0][] }[];
  };
  const endpoints = new Set<string>();
  for (const deployment of deployments) {
    for (const operation of deployment.operations ?? []) {
      const profile = operation.authProfile;
      if (profile?.type === "oauth2-jwt-bearer")
        endpoints.add(profile.tokenEndpoint);
    }
  }
  return endpoints;
}

/**
 * The companion names each reviewed auth profile reads beside a deployment's
 * credential, such as an AWS access key id: required, then optional.
 */
function authorityCompanionNames(
  authority: Authority,
  hosts: readonly string[] | undefined = undefined,
  replay = false,
  ready: ReadonlySet<string> = new Set(),
) {
  const required = new Set<string>();
  const optional = new Set<string>();
  const { deployments } = authority.input as {
    deployments: {
      deploymentId: string;
      providerId: string;
      operations?: Parameters<typeof resolveAuthProfile>[0][];
    }[];
  };
  for (const deployment of deployments) {
    if (hosts !== undefined && !hosts.includes(deployment.providerId)) continue;
    if (replay && replayUnready(deployment, ready)) continue;
    for (const operation of deployment.operations ?? []) {
      let names: ReturnType<typeof companionReferences>;
      try {
        names = companionReferences(resolveAuthProfile(operation));
      } catch {
        continue;
      }
      for (const name of names.required) required.add(name);
      for (const name of names.optional) optional.add(name);
    }
  }
  return { required: [...required].sort(), optional: [...optional].sort() };
}

// An access key id shaped value the gateway signs with, beside the placeholder
// secret. Only the recording proxy's re-signing reaches a provider.
const SYNTHETIC_ACCESS_KEY_ID = LOCAL_PLACEHOLDER_ACCESS_KEY_ID;

/**
 * Proxy mode gives every compiled credential the loopback placeholder (the
 * recorder swaps in its own key outside this process; replay needs none).
 * Live mode reads the keys from the serving process's environment.
 */
function compiledCredentialEnvironment(
  authority: Authority,
  descriptors: ProviderDescriptors,
  {
    live,
    environment,
    hosts,
    memberProof = false,
    replayReady = new Set(),
  }: {
    live: boolean;
    environment: NodeJS.ProcessEnv;
    hosts?: readonly string[];
    /** An explicit member proof keeps its selected member. */
    memberProof?: boolean;
    /** Replay-unready members a provider-pinned session reaches. */
    replayReady?: ReadonlySet<string>;
  },
) {
  const credentials: Record<string, string> = {};
  // The replay double serves no fault exchange for a replay-unready member,
  // and an ordinary session has no recording of one, so every proxy session,
  // replay or record, gives such a member no placeholder: it is unready and
  // its Group routes through its other members, whatever endpoint settings
  // are present. A session whose provider-pinned cells reach one names it in
  // replayReady.
  const withoutSigners = !live && !memberProof;
  for (const name of authorityCredentialNames(
    authority,
    descriptors,
    hosts,
    withoutSigners,
    replayReady,
  )) {
    if (!live) {
      credentials[name] = LOCAL_PLACEHOLDER;
      continue;
    }
    const value = environment[name];
    if (typeof value === "string" && value.length > 0) {
      credentials[name] = value;
    }
  }
  // Replay fills a required companion with a synthetic key id; an optional
  // one, such as a session token, stays unset. Live mode reads both.
  const companions = authorityCompanionNames(
    authority,
    hosts,
    withoutSigners,
    replayReady,
  );
  for (const name of [...companions.required, ...companions.optional]) {
    if (!live) {
      if (companions.required.includes(name))
        credentials[name] = SYNTHETIC_ACCESS_KEY_ID;
      continue;
    }
    const value = environment[name];
    if (typeof value === "string" && value.length > 0) {
      credentials[name] = value;
    }
  }
  return credentials;
}

/** Refuses option combinations before anything starts. */
function assertTargetOptions({
  providerProxyOrigin,
  live,
  tagDeployments,
  continuationLoss,
  directGroups,
  memberProof,
  credentialHosts,
}: {
  [
    Key in
      | "providerProxyOrigin"
      | "live"
      | "tagDeployments"
      | "continuationLoss"
      | "directGroups"
      | "memberProof"
      | "credentialHosts"
  ]: TargetOptions[Key] | undefined;
}) {
  if (credentialHosts !== undefined && (live || !providerProxyOrigin)) {
    throw new Error(
      "credential hosts are for record runs through the provider proxy",
    );
  }
  if (
    memberProof &&
    (!providerProxyOrigin ||
      live ||
      directGroups ||
      tagDeployments ||
      continuationLoss)
  ) {
    throw new Error("Member proof requires an isolated provider proxy target");
  }
  if (!live && providerProxyOrigin === undefined) {
    throw new Error(
      "the gateway-compiled target needs a provider proxy unless live",
    );
  }
  if (live && tagDeployments) {
    throw new Error("deployment tags are for the replay double, never live");
  }
}

export function compiledSlotEnvironment(
  authority: Authority,
  descriptors: ProviderDescriptors,
  environment: NodeJS.ProcessEnv,
) {
  const companions = authorityCompanionNames(authority);
  const credentials = new Set([
    ...authorityCredentialNames(authority, descriptors),
    ...companions.required,
    ...companions.optional,
    ...Object.values(descriptors).flatMap((descriptor) => [
      descriptor.defaultEnvVar,
      ...(descriptor.defaultEnvVarAliases ?? []),
    ]),
  ]);
  const values: Record<string, string> = {};
  const { deployments } = authority.input as {
    deployments: CompiledBindingIdentity["deployment"][];
  };
  for (const deployment of deployments) {
    const resolved: Record<string, string> = {};
    try {
      resolveCompiledEndpoint(
        { tenantId: authority.tenantId, deployment },
        {
          resolve: (_identity, ref) => {
            if (
              ref.kind !== "environment" ||
              ref.reference.startsWith("TOKEDEX_") ||
              credentials.has(ref.reference)
            )
              return undefined;
            const value = environment[ref.reference];
            if (typeof value === "string") resolved[ref.reference] = value;
            return value;
          },
        },
      );
    } catch {
      // Like the gateway's readiness check, an endpoint this environment
      // cannot resolve leaves its Deployment unready and passes none of its values.
      continue;
    }
    Object.assign(values, resolved);
  }
  return values;
}

/**
 * The compiled Node gateway, composed in-process as the standalone gateway
 * composes it: installed compiled authority, store-derived gateway state, and
 * the gateway's compiled HTTP app. The bearer is a virtual key minted under
 * a verifier root fresh per process; the master key only seeds the store.
 */
async function startCompiledGatewayTarget({
  providerProxyOrigin = undefined,
  live = false,
  commitSha,
  port = 0,
  environment = process.env,
  tagDeployments = false,
  admissionLogPath = undefined,
  continuationLoss = false,
  directGroups = false,
  replayOnly = false,
  memberProof,
  captureObserver,
  captureRequest,
  agentWire,
  onRequest,
  onCost,
  credentialHosts,
  liveProvider,
  replayReady = new Set(),
  isolatedReplayDeployments,
}: TargetOptions) {
  if (
    liveProvider !== undefined &&
    (!live || !liveProvider || providerProxyOrigin || credentialHosts)
  )
    throw new Error(
      "Provider isolation requires a live gateway without a proxy",
    );
  assertTargetOptions({
    providerProxyOrigin,
    live,
    tagDeployments,
    continuationLoss,
    directGroups,
    memberProof,
    credentialHosts,
  });
  if (
    isolatedReplayDeployments &&
    (!replayOnly ||
      live ||
      !providerProxyOrigin ||
      new URL(providerProxyOrigin).hostname !== "127.0.0.1")
  ) {
    throw new Error(
      "Isolated deployment proofs require an offline loopback provider",
    );
  }
  if (replayReady.size > 0 && (live || tagDeployments || memberProof))
    throw new Error(
      "replay-ready members are for a provider-pinned proxy session",
    );
  // The built packages load only once they are known current, so a stale or
  // missing build fails with the rebuild instruction, not a module error.
  await assertGatewayDistCurrent();
  const [
    { PROVIDER_DESCRIPTORS },
    { computeMasterKeyVerifier, createObservabilityRecorder, mintVirtualKey },
    {
      createCompiledGatewayApp,
      createCompiledGatewayDepsFromStore,
      createInstalledCompiledGatewayAuthority,
    },
  ] = await Promise.all([
    import("@tokedex/engine"),
    import("@tokedex/gateway"),
    import("./compiled-gateway-dist.ts"),
  ]);
  const installed =
    memberProof?.installed ?? createInstalledCompiledGatewayAuthority();
  if (memberProof && !memberProof.installed) {
    const { assertProofRuntimeCurrent } =
      await import("./member-proof-authority.ts");
    await assertProofRuntimeCurrent(memberProof.expected);
  }
  const projection = memberProof
    ? (await import("./member-proof-authority.ts")).memberProofAuthority(
        installed,
        memberProof.expected,
        memberProof.deploymentId,
        memberProof.dialect,
        memberProof.groupId,
      )
    : undefined;
  const authority = projection?.authority ?? installed.authority;
  const replay =
    replayOnly && !live && !memberProof
      ? replayProviderBindings(
          (
            authority.input as {
              deployments: CompiledBindingIdentity["deployment"][];
            }
          ).deployments.filter((deployment) =>
            // Isolated proofs supply their own loopback replies and never
            // exchange credentials. Even these routes need synthetic slots.
            isolatedReplayDeployments
              ? isolatedReplayDeployments.has(deployment.deploymentId)
              : !replayUnready(deployment, replayReady),
          ),
          undefined,
          isolatedReplayDeployments ?? replayReady,
        )
      : undefined;
  const bearer = mintDeveloperBearer();
  const env = {
    [VERIFIER_ROOT_ENV]: randomBytes(32).toString("hex"),
    TOKEDEX_ENVIRONMENT: "local",
    ...(commitSha === undefined ? {} : { TOKEDEX_COMMIT_SHA: commitSha }),
    ...compiledSlotEnvironment(
      authority,
      PROVIDER_DESCRIPTORS as ProviderDescriptors,
      replay?.environment ?? environment,
    ),
    ...compiledCredentialEnvironment(
      authority,
      PROVIDER_DESCRIPTORS as ProviderDescriptors,
      {
        live,
        environment,
        memberProof: memberProof !== undefined,
        replayReady,
        ...(credentialHosts === undefined ? {} : { hosts: credentialHosts }),
        ...(liveProvider === undefined ? {} : { hosts: [liveProvider] }),
      },
    ),
  };
  // Callers reach the gateway on a virtual key, as real tenants do: public
  // tool custody engages only for a virtual key, so a master-key run would
  // never exercise it.
  const virtual = mintVirtualKey(undefined, env);
  const health = tagDeployments ? createHealthTracker() : undefined;
  const debug = environment.AA_ROUTER_TARGET_DEBUG === "1";
  const proofObservations: { host: string; pathname: string }[] = [];
  const providerFetch =
    providerProxyOrigin === undefined
      ? fetch
      : loopbackProviderFetch(providerProxyOrigin, fetch, {
          tagDeployments,
          origins: new Set(
            (
              authority.input as {
                deployments: CompiledBindingIdentity["deployment"][];
              }
            ).deployments.flatMap((deployment) => {
              // An endpoint this environment cannot resolve is unready, so
              // the gateway never sends to it.
              try {
                return [
                  new URL(
                    resolveCompiledEndpoint(
                      { tenantId: authority.tenantId, deployment },
                      {
                        resolve: (_identity, ref) =>
                          env[ref.reference as keyof typeof env],
                      },
                    ).origin,
                  ).origin,
                ];
              } catch {
                return [];
              }
            }),
          ),
          ...(memberProof
            ? {
                observe: (value: { host: string; pathname: string }) =>
                  proofObservations.push(value),
              }
            : {}),
        });
  const compositionOptions: Parameters<
    typeof createCompiledGatewayDepsFromStore
  >[0] = {
    authority,
    installed: authority,
    ...(health === undefined ? {} : { health }),
    baseEnv: env,
    fetchImpl: agentWire
      ? agentWire.instrument(providerFetch, tokenEndpoints(authority))
      : providerFetch,
    logger: (entry) => {
      if (debug) console.error(`[gateway-compiled] ${JSON.stringify(entry)}`);
      onRequest?.(entry);
      if (admissionLogPath === undefined) return;
      const record = admissionRecordFromGatewayEntry(entry);
      if (record !== undefined) appendAdmissionRecord(admissionLogPath, record);
    },
    observabilityEnabled: onCost !== undefined,
    ...(onCost === undefined
      ? {}
      : {
          observability: {
            // Pricing is request-scoped. Read the settled card and hosted
            // units before another attempt can change this request's state.
            sinkFor(context) {
              return createObservabilityRecorder({
                otelDrains: [
                  {
                    export: (_payload, call) => {
                      if (call && "terminal" in call)
                        onCost(agentCharge(call, context.pricing));
                    },
                  },
                ],
              }).sinkFor(context);
            },
          },
        }),
    state: {
      config: {
        server: {
          masterKeyVerifier: computeMasterKeyVerifier(bearer, env),
          port,
        },
        virtualKeys: [virtual.entry],
      },
    },
  };
  if (continuationLoss || directGroups) {
    if (live || tagDeployments)
      throw new Error("continuation loss requires an isolated replay target");
    const { startContinuationLossGateway } =
      await import("./continuation-loss-gateway.ts");
    const fixture = await startContinuationLossGateway({
      installed,
      options: compositionOptions,
      ownerKey: `virtual:${virtual.entry.keyId}`,
      port,
      directGroups,
    });
    return Object.freeze({
      kind: "gateway-compiled",
      bearer: virtual.token,
      expectedReleaseEnvironment: "local",
      providerMode: "proxy",
      ...fixture,
    });
  }
  let deps = createCompiledGatewayDepsFromStore(compositionOptions);
  if (!live && providerProxyOrigin !== undefined) {
    deps = {
      ...deps,
      compiled: {
        ...deps.compiled,
        ports: {
          ...deps.compiled.ports,
          authentication: isolatedReplayDeployments
            ? {
                isReady: ({ deployment }) =>
                  isolatedReplayDeployments.has(deployment.deploymentId),
                resolve:
                  ({ deployment }, operation) =>
                  async (request) => {
                    if (!isolatedReplayDeployments.has(deployment.deploymentId))
                      throw new Error(
                        "Attempted to serve outside the isolated Group",
                      );
                    return {
                      ...request.headers,
                      "x-replay-provider": deployment.providerId,
                      "x-replay-model": deployment.upstreamModelId,
                      "x-replay-dialect": operation.providerDialectId,
                      "x-replay-deployment": deployment.deploymentId,
                    };
                  },
              }
            : placeholderTokenResolver(deps.compiled.ports.authentication),
        },
      },
    };
  }
  if (captureObserver) {
    const existing = deps.compiled.ports.observer;
    deps = {
      ...deps,
      compiled: {
        ...deps.compiled,
        ports: {
          ...deps.compiled.ports,
          observer: (event) => {
            existing?.(event);
            captureObserver(event);
          },
        },
      },
    };
  }
  const { app, runtime } = createCompiledGatewayApp({
    ...(tagDeployments
      ? {
          ...deps,
          compiled: {
            ...deps.compiled,
            ports: {
              ...deps.compiled.ports,
              authentication: deploymentNamingResolver(
                deps.compiled.ports.authentication,
              ),
            },
          },
        }
      : deps),
    modelGroupAdmissionLog: admissionLogPath !== undefined,
  });
  let server: ReturnType<typeof serve>;
  const origin = await new Promise(
    (resolveOrigin: (origin: string) => void) => {
      server = serve(
        {
          fetch: (request) => {
            const next = async () => app.fetch(request);
            const serveRequest = () =>
              captureRequest ? captureRequest(request, next) : next();
            return agentWire ? agentWire.observe(serveRequest) : serveRequest();
          },
          hostname: "127.0.0.1",
          port,
        },
        (info) => resolveOrigin(`http://127.0.0.1:${info.port}`),
      );
    },
  );
  return Object.freeze({
    kind: "gateway-compiled",
    baseUrl: origin,
    ...(projection
      ? {
          proofIdentity: projection.identity,
          proofObservations: () => structuredClone(proofObservations),
        }
      : {}),
    bearer: virtual.token,
    clientProfile: (model: string, clientDialectId: string) =>
      [...runtime.discovery(), ...runtime.modelGroupDiscovery()].find(
        (entry) =>
          entry.publicModelId === model &&
          entry.clientDialectId === clientDialectId,
      )?.clientProfile,
    expectedReleaseEnvironment: "local",
    providerMode: live ? "live" : "proxy",
    stop: async () => {
      health?.close();
      await closeServer(server);
    },
  });
}

export {
  authorityCompanionNames,
  authorityCredentialNames,
  compiledCredentialEnvironment,
  loopbackProviderFetch,
  startCompiledGatewayTarget,
};
