import {
  contentDigest,
  type CompiledDeployment,
} from "@tokedex/provider-configuration";
import { resolveAuthProfile, trustedChatPathPrefix } from "@tokedex/provider-runtime-assets/trusted-composition";
import { implementationClosureDigest } from "../framework/implementation-closure.js";
import { placeholderSlotResolver, resolveTenantEndpoint, type SlotReference } from '@tokedex/provider-configuration/tenant-slots';
import { MESSAGES_HOSTS } from '@tokedex/provider-configuration/messages-hosts';

/** Secret-free native request facts checked by a test-only gateway preload. */
export interface ExternalGatewayNativeRequestPredicateV2 {
  readonly method: "POST";
  readonly url: string;
  readonly model: string;
  readonly providerDialectId: string;
  readonly nativeOperationId: string;
  /** Profile identity and header grammar, never a credential value. */
  readonly authProfileId: string;
  readonly authorizationHeader: string;
  readonly authorizationScheme: "Bearer" | "api-key";
  /** Whether the installed wire carries its model in JSON rather than its path. */
  readonly modelLocation: "body" | "path";
  /** Buffered and streaming native wires are distinct sealed requests. */
  readonly stream: boolean;
  /** Installed protocol determines whether stream is encoded in body or URL. */
  readonly streamLocation: "body" | "url";
}

/**
 * Code-owned native wire facts. The compiled catalogue selects an installed
 * operation; it cannot substitute an arbitrary URL or authentication shape.
 * This is intentionally an adapter contract, not provider-ID routing logic.
 */
const NATIVE_WIRE = Object.freeze({
  "openai.chat-completions.create": {
    path: (_model: string, _stream: boolean) => "/v1/chat/completions",
    header: "authorization",
    scheme: "Bearer" as const,
    modelLocation: "body" as const,
    streamLocation: "body" as const,
  },
  "openai.responses.create": {
    path: (_model: string, _stream: boolean) => "/v1/responses",
    header: "authorization",
    scheme: "Bearer" as const,
    modelLocation: "body" as const,
    streamLocation: "body" as const,
  },
  "anthropic.messages.create": {
    path: (_model: string, _stream: boolean) => "/v1/messages",
    header: "x-api-key",
    scheme: "api-key" as const,
    modelLocation: "body" as const,
    streamLocation: "body" as const,
  },
  "google.generate-content.create": {
    path: (model: string, stream: boolean) =>
      `/v1beta/models/${encodeURIComponent(model)}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`,
    header: "x-goog-api-key",
    scheme: "api-key" as const,
    modelLocation: "path" as const,
    streamLocation: "url" as const,
  },
} as const);

export function nativeRequestPredicateFromCompiledV2(input: {
  readonly deployment: CompiledDeployment;
  /** Offline runs omit it: each slot then takes the fixtures' placeholder value. */
  readonly resolveSlot?: (reference: SlotReference) => string | undefined;
  readonly operation: CompiledDeployment["operations"][number];
  readonly stream?: boolean;
}): ExternalGatewayNativeRequestPredicateV2 {
  const wire =
    NATIVE_WIRE[input.operation.nativeOperationId as keyof typeof NATIVE_WIRE];
  if (wire === undefined)
    throw new Error(
      "external gateway executor has no installed native wire contract",
    );
  const stream = input.stream ?? false;
  // A reviewed OpenAI-compatible host names its own Chat path prefix (DeepInfra's /v1/openai).
  const prefix =
    input.operation.nativeOperationId === "openai.chat-completions.create"
      ? trustedChatPathPrefix(input.deployment.providerId)
      : undefined;
  const path =
    prefix === undefined
      ? wire.path(input.deployment.upstreamModelId, stream)
      : `${prefix}/chat/completions`;
  // An origin may carry a path (Fireworks serves under /inference); the wire path follows it.
  const url = new URL(
    `${resolveTenantEndpoint(input.deployment.providerApiOrigin, input.deployment.slots, input.deployment.slotResolverRefs, input.resolveSlot ?? placeholderSlotResolver(input.deployment.slots, input.deployment.slotResolverRefs)).origin.replace(/\/+$/u, "")}${path}`,
  ).toString();
  // Each Provider names its own profile for the installed header grammar,
  // except a reviewed Messages host, which keeps the Anthropic profile unless
  // its row names its own, and then sends that profile's header.
  const messagesHost =
    input.operation.nativeOperationId === "anthropic.messages.create"
      ? MESSAGES_HOSTS.find((host) => host.providerId === input.deployment.providerId)
      : undefined;
  const hostProfile =
    messagesHost?.authProfileId === undefined
      ? undefined
      : resolveAuthProfile({ authProfileId: messagesHost.authProfileId });
  if (hostProfile !== undefined && hostProfile.type !== "bearer" && hostProfile.type !== "api-key")
    throw new Error("external gateway executor has no installed header grammar for this Messages host profile");
  const header = hostProfile?.header ?? wire.header;
  const scheme =
    hostProfile === undefined ? wire.scheme : hostProfile.type === "bearer" ? ("Bearer" as const) : ("api-key" as const);
  const expectedProfile = messagesHost !== undefined
    ? messagesHost.authProfileId ?? "anthropic.api-key"
    : `${input.deployment.providerId}.${wire.scheme === "Bearer" ? "bearer" : "api-key"}`;
  // An operation that carries its own reviewed profile definition (a templated
  // host's static key) is held to that definition matching the wire's grammar.
  const explicit = input.operation.authProfile;
  const admitted =
    explicit === undefined
      ? input.operation.authProfileId === expectedProfile
      : explicit.type === (scheme === "Bearer" ? "bearer" : "api-key") &&
        explicit.header === header;
  if (!admitted)
    throw new Error(
      "compiled operation auth profile does not match its installed native wire contract",
    );
  return Object.freeze({
    method: "POST",
    url,
    model: input.deployment.upstreamModelId,
    providerDialectId: input.operation.providerDialectId,
    nativeOperationId: input.operation.nativeOperationId,
    authProfileId: input.operation.authProfileId,
    authorizationHeader: header,
    authorizationScheme: scheme,
    modelLocation: wire.modelLocation,
    stream,
    streamLocation: wire.streamLocation,
  });
}

/**
 * This is the complete code-owned implementation closure. It deliberately
 * excludes the upstream provider SDK implementation while covering controller
 * binding, prerequisite, relay, predicates, rich request/assertion semantics,
 * future opt-in launcher, trusted gateway composition, and evidence path that
 * make a run valid. Provider SDK source remains a consumed artifact; the
 * composition that supplies its base URL and fetch implementation is sealed.
 */
export const EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2 = Object.freeze([
  "typescript/packages/_live-conformance/src/post-sdk/call-accounting-v3.ts",
  "typescript/packages/_live-conformance/src/post-sdk/cost-estimate-v2.ts",
  "typescript/packages/provider-configuration/src/pricing.ts",
  "typescript/packages/provider-configuration/src/model-metadata.ts",
  "typescript/packages/_live-conformance/src/post-sdk/native-usage-observation-v2.ts",
  "typescript/packages/codecs/src/anthropic/parse-sse.ts",
  "typescript/packages/_live-conformance/src/post-sdk/artifact-representatives-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/offline-public-rich-inventory-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/offline-public-rich-gateway-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/offline-public-rich-stream-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/binding-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-gateway-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/in-container-module-v2.ts",
  "typescript/packages/_live-conformance/src/in-container/public-invoke.ts",
  "typescript/packages/_live-conformance/src/in-container/state-file.ts",
  "typescript/packages/_live-conformance/src/in-container/relay-listener.ts",
  "typescript/packages/_live-conformance/src/in-container/relay-sidecar.ts",
  "typescript/packages/_live-conformance/src/in-container/refuse-egress.ts",
  "typescript/packages/gateway/src/healthcheck.ts",
  "typescript/packages/gateway/src/healthcheck-probe.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-node-gateway-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/cohort-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/combined-authority-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/consumed-sdk-rich-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/adaptive-diagnostic-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/adaptive-response-observation-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/adaptive-diagnostic-authority-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/adaptive-continuation-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/adaptive-conformance-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/adaptive-diagnostic-manifest-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/controlled-provider-fetch-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/sealed-case-authority-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/compiled-authority-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/custom-tool-gateway-fixture.ts",
  "typescript/packages/_live-conformance/src/post-sdk/external-gateway-contract-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/external-gateway-executor-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/gateway-cell-fixtures-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/history-diagnostic-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/history-diagnostic-authority-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/history-diagnostic-manifest-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/evidence-persistence-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/evidence-schema-v2.ts",
  // The main-module guard every live CLI calls; the nested CLI closures inherit it.
  "typescript/scripts/invoked-as-main.mjs",
  "typescript/packages/_live-conformance/src/post-sdk/live-run-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/external-gateway-preload-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/manifest-v2.ts",
  "typescript/packages/_live-conformance/src/framework/route-identity.ts",
  "typescript/packages/_live-conformance/src/post-sdk/namespaced-custom-tool-gateway-fixture.ts",
  "typescript/packages/_live-conformance/src/post-sdk/offline-public-text-stream-inventory-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/ports-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/public-response-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/run-controller-v2.ts",
  "typescript/packages/_live-conformance/src/post-sdk/rich-scenarios-v2.ts",
  "typescript/packages/provider-runtime-assets/src/trusted-composition.ts",
  "typescript/packages/_live-conformance/src/post-sdk/gateway-artifact-run.ts",
  "typescript/packages/_live-conformance/src/post-sdk/gateway-artifact-parts.ts",
  "typescript/packages/_live-conformance/src/post-sdk/artifact-cell-test.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-node-cli-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-node-cli.sealed.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-node-cli.rich-1.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-node-cli.rich-2.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-node-cli.rich-3.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-node-cli.rich-4.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-node-cli.rich-5.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-node-cli.rich-6.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-node-cli.launcher-1.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-node-cli.launcher-2.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-node-cli.relay.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-node-cli.startup.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-node-cli.transcripts.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.readiness.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.relay.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.launcher.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.startup.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.store-migration.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.transcripts.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.custom-grammar.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.text-1.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.text-2.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.text-3.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.text-4.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.text-5.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.text-6.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.text-7.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.text-8.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.rich-1.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.rich-2.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.rich-3.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.rich-4.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.rich-5.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.rich-6.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.rich-7.gateway-artifact.ts",
  "typescript/packages/_live-conformance/src/post-sdk/built-docker-image.rich-8.gateway-artifact.ts",
] as const);

export interface ExternalGatewayImplementationSourceRecordV2 {
  readonly repoRelativePath: string;
  readonly sourceText: string;
}

export type ExternalGatewayImplementationSourceReaderV2 = (
  repoRelativePath: (typeof EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2)[number],
) => string | Promise<string>;

export function externalGatewayExecutorClosureDigestFromRecordsV2(
  recordsInput: readonly ExternalGatewayImplementationSourceRecordV2[],
): string {
  const records = new Map(
    recordsInput.map((record) => [record.repoRelativePath, record]),
  );
  if (
    records.size !== recordsInput.length ||
    EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2.some(
      (path) => !records.has(path),
    )
  ) {
    throw new Error(
      "external gateway executor closure public records must exactly match the required public path set without duplicates",
    );
  }
  return implementationClosureDigest(
    recordsInput.map(({ repoRelativePath, sourceText }) => ({
      repoRelativePath,
      contentDigest: contentDigest(
        "live-conformance-implementation-source.v1",
        {
          repoRelativePath,
          sourceText,
        },
      ),
    })),
  );
}

export async function externalGatewayExecutorClosureDigestFromReaderV2(
  reader: ExternalGatewayImplementationSourceReaderV2,
): Promise<string> {
  return externalGatewayExecutorClosureDigestFromRecordsV2(
    await Promise.all(
      EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2.map(
        async (repoRelativePath) => ({
          repoRelativePath,
          sourceText: await reader(repoRelativePath),
        }),
      ),
    ),
  );
}

export function externalGatewayExecutorRevisionV2(input: {
  readonly groupId: string;
  readonly implementationClosureDigest: string;
  readonly predicate: ExternalGatewayNativeRequestPredicateV2;
}): string {
  return contentDigest("executor.post-sdk.current-config.external-proxy.v2", {
    groupId: input.groupId,
    implementationClosureDigest: input.implementationClosureDigest,
    predicate: input.predicate,
  } as never);
}
