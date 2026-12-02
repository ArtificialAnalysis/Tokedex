export type AuthenticationEnvelope = { status: number; code: unknown };
export type DiscoveryAuthentication = "bearer" | "public";
export type RouterCapabilities = {
  unauthenticated: AuthenticationEnvelope;
  malformedBearer: {
    local: AuthenticationEnvelope;
    hosted: AuthenticationEnvelope;
  };
  modelsAuth: DiscoveryAuthentication;
  /** Absent where the gateway variant serves no `/v1/router/capabilities`. */
  capabilitiesAuth?: DiscoveryAuthentication;
  discovery: "managed" | "compiled";
};
export type RouterTarget = {
  baseUrl: string;
  apiKeyEnv?: string;
  capabilities: RouterCapabilities;
  expectedReleaseEnvironment?: string;
  kind: "router";
  label: string;
  loopback: boolean;
  protocol: "router";
  reasoningEffort?: string;
  source: string;
  gatewayVariant: keyof typeof TARGET_CAPABILITIES;
  /** Actual authenticated grants of the isolated continuation fixture. */
  modelDiscoveryGrants?: readonly string[];
};
export const MODEL_DISCOVERY_GRANTS_ENV =
  "AA_ROUTER_INTEGRATION_MODEL_DISCOVERY_GRANTS";
export type ProviderNativeTarget = {
  baseUrl: string;
  apiKeyEnv?: string;
  kind: "provider-native";
  label: string;
  loopback: boolean;
  model: string;
  protocol: "responses" | "chat-completions" | "messages";
  reasoningEffort?: string;
  source: string;
};
export type IntegrationTarget = RouterTarget | ProviderNativeTarget;
import assert from "node:assert/strict";
import { EndpointIntegrationError } from "../errors.ts";
import {
  TARGET_CAPABILITIES,
  targetKindFromEnvironment,
} from "../targets/capabilities.ts";
import type { Release } from "./types.ts";
import type { MatrixCell } from "../matrix/cells.ts";
import type { SlugBinding } from "../targets/slug-bindings.ts";
const REVIEWED_NONPROD_SOURCE = "reviewed-nonprod";

const TARGET_PROTOCOLS = new Set([
  "router",
  "responses",
  "chat-completions",
  "messages",
]);

const REASONING_EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

function isLoopbackHostname(hostname: string) {
  return (
    hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]"
  );
}

function targetFromEnvironment(
  environment = process.env,
): Readonly<IntegrationTarget> | undefined {
  const rawBaseUrl = environment.AA_ROUTER_INTEGRATION_BASE_URL?.trim();
  if (!rawBaseUrl) {
    if (
      environment.AA_ROUTER_INTEGRATION_PROTOCOL?.trim() ||
      environment.AA_ROUTER_INTEGRATION_MODEL?.trim() ||
      environment.AA_ROUTER_INTEGRATION_REASONING_EFFORT?.trim()
    ) {
      throw new EndpointIntegrationError(
        "AA_ROUTER_INTEGRATION_BASE_URL is required when protocol, model, or reasoning effort is configured",
      );
    }
    return undefined;
  }
  let parsed;
  try {
    parsed = new URL(rawBaseUrl);
  } catch {
    throw new EndpointIntegrationError(
      "AA_ROUTER_INTEGRATION_BASE_URL must be an absolute HTTP(S) URL",
    );
  }
  const loopback = isLoopbackHostname(parsed.hostname);
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    (parsed.protocol === "http:" && !loopback) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new EndpointIntegrationError(
      "AA_ROUTER_INTEGRATION_BASE_URL must be HTTPS (or HTTP on loopback) without credentials, query, or fragment",
    );
  }
  const pathname = parsed.pathname.replace(/\/+$/u, "");
  parsed.pathname = pathname === "" ? "/" : pathname;
  const protocol =
    environment.AA_ROUTER_INTEGRATION_PROTOCOL?.trim() || "router";
  if (!TARGET_PROTOCOLS.has(protocol)) {
    throw new EndpointIntegrationError(
      "AA_ROUTER_INTEGRATION_PROTOCOL must be router, responses, chat-completions, or messages",
    );
  }
  // The gateway variant behind a router endpoint (Worker or Node gateway) only
  // shapes the preflight's expectations; provider-native targets have none.
  const gatewayVariant = targetKindFromEnvironment(environment);
  if (
    protocol !== "router" &&
    environment.AA_ROUTER_INTEGRATION_TARGET_KIND?.trim()
  ) {
    throw new EndpointIntegrationError(
      "AA_ROUTER_INTEGRATION_TARGET_KIND is only valid for router targets",
    );
  }
  const model = environment.AA_ROUTER_INTEGRATION_MODEL?.trim();
  if (model && (!/^[\x20-\x7e]{1,256}$/u.test(model) || model.includes('"'))) {
    throw new EndpointIntegrationError(
      "AA_ROUTER_INTEGRATION_MODEL must be a safe printable model identifier",
    );
  }
  if (protocol === "router" && model) {
    throw new EndpointIntegrationError(
      "AA_ROUTER_INTEGRATION_MODEL is only valid for provider-native targets",
    );
  }
  if (protocol !== "router" && !model) {
    throw new EndpointIntegrationError(
      "AA_ROUTER_INTEGRATION_MODEL is required for provider-native targets",
    );
  }
  const reasoningEffort =
    environment.AA_ROUTER_INTEGRATION_REASONING_EFFORT?.trim();
  if (reasoningEffort && !REASONING_EFFORTS.has(reasoningEffort)) {
    throw new EndpointIntegrationError(
      "AA_ROUTER_INTEGRATION_REASONING_EFFORT must be none, minimal, low, medium, high, xhigh, or max",
    );
  }
  const common = {
    baseUrl: parsed.toString().replace(/\/$/u, ""),
    label: parsed.host,
    loopback,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    source: "configured",
  };
  if (protocol === "router") {
    const grantsJson = environment[MODEL_DISCOVERY_GRANTS_ENV];
    let modelDiscoveryGrants: readonly string[] | undefined;
    if (grantsJson !== undefined) {
      const grants: unknown = JSON.parse(grantsJson);
      assert.ok(
        loopback &&
          (gatewayVariant === "worker" ||
            gatewayVariant === "worker-compiled") &&
          environment.AA_ROUTER_INTEGRATION_CONTINUATION_CONTROL,
        "scoped model discovery requires the isolated continuation Worker target",
      );
      assert.ok(
        Array.isArray(grants) &&
          grants.length > 0 &&
          grants.every(
            (model) =>
              typeof model === "string" &&
              !model.includes("*") &&
              /^[\x20-\x7e]{1,256}$/u.test(model),
          ) &&
          new Set(grants).size === grants.length,
        "model discovery grants must be distinct explicit model identifiers",
      );
      modelDiscoveryGrants = Object.freeze([...grants]);
    }
    return Object.freeze({
      ...common,
      capabilities: TARGET_CAPABILITIES[gatewayVariant],
      kind: "router",
      protocol: "router",
      gatewayVariant,
      ...(modelDiscoveryGrants === undefined ? {} : { modelDiscoveryGrants }),
    });
  }
  if (!["responses", "chat-completions", "messages"].includes(protocol)) {
    throw new EndpointIntegrationError(
      "provider-native target has an invalid protocol",
    );
  }
  if (typeof model !== "string") {
    throw new EndpointIntegrationError("provider-native target has no model");
  }
  const providerProtocol = protocol as ProviderNativeTarget["protocol"];
  return Object.freeze({
    ...common,
    kind: "provider-native",
    model,
    protocol: providerProtocol,
  });
}

async function resolveIntegrationTarget(environment = process.env) {
  const target = targetFromEnvironment(environment);
  if (
    target === undefined ||
    (target.protocol === "router" &&
      target.gatewayVariant !== "gateway" &&
      target.gatewayVariant !== "gateway-compiled")
  ) {
    throw new EndpointIntegrationError(
      "Public endpoint entry requires an explicit gateway target; Worker runs must use the app endpoint entry",
    );
  }
  return target;
}

function verifiedLocalRouterTarget(
  target:
    { source?: string; loopback?: boolean; protocol?: string } | undefined,
  release: Release | undefined,
) {
  return (
    target?.source === "configured" &&
    target.loopback === true &&
    target.protocol === "router" &&
    release?.environment === "local"
  );
}

function targetLimitation(
  reason: string,
  classification: string = "client_interface_unsupported",
) {
  return { classification, expected: true, reason, supported: false };
}

/**
 * Whether a router target can attempt a cell. A compiled binding is judged
 * per protocol (compiled groups are per dialect); an unbound slug has
 * nothing to address there, which is an expected limitation of the target,
 * not a discovery failure.
 */
function targetCellSupport(
  target: Pick<IntegrationTarget, "protocol"> & Partial<IntegrationTarget>,
  cell: MatrixCell,
  availableSlugs: Set<string>,
  {
    binding = undefined,
    availableAddresses = undefined,
  }: {
    binding?: SlugBinding;
    availableAddresses?: ReadonlySet<string>;
  } = {},
) {
  if (target.protocol === "router") {
    if (binding?.kind === "unbound") {
      return {
        classification: "gateway_model_discovery_failure",
        expected: true,
        supported: false,
        reason: binding.reason,
      };
    }
    const available =
      availableAddresses === undefined
        ? availableSlugs.has(cell.slug)
        : availableAddresses.has(compiledAddress(cell.slug, cell.protocol));
    return available
      ? { supported: true }
      : {
          classification: "gateway_model_discovery_failure",
          expected: target.source !== REVIEWED_NONPROD_SOURCE,
          supported: false,
          reason:
            binding === undefined || binding.requestModel === cell.slug
              ? `${cell.slug} is unavailable at the configured endpoint`
              : `${binding.requestModel}, bound for ${cell.slug}, is unavailable on ${cell.protocol} at the configured endpoint`,
        };
  }
  if (cell.client !== "curl") {
    return targetLimitation(
      "provider-native targets currently exercise raw HTTP clients only",
    );
  }
  if (cell.protocol !== target.protocol) {
    return targetLimitation(
      `the configured endpoint exposes ${target.protocol}, not ${cell.protocol}`,
    );
  }
  if (cell.slug !== directTargetSlug(target.protocol)) {
    return targetLimitation(
      "the provider-native endpoint uses one configured model",
    );
  }
  if (cell.fidelity !== "strict") {
    return targetLimitation(
      "provider-native targets do not expose the router fidelity-policy dimension",
    );
  }
  if (!cell.scenario.startsWith("non-agent-")) {
    return targetLimitation(
      "provider-native targets do not expose the router agent harness contract",
    );
  }
  return { supported: true };
}

/** The availability key of one matrix slug on one protocol. */
function compiledAddress(slug: string, protocol: string) {
  return `${slug}::${protocol}`;
}

// The matrix slug whose cells stand for the provider's one configured model:
// a model that provider serves natively on that protocol.
function directTargetSlug(protocol: string) {
  return protocol === "messages"
    ? "anthropic/claude-haiku-5.5"
    : "openai/gpt-6-luna";
}

export {
  REVIEWED_NONPROD_SOURCE,
  TARGET_PROTOCOLS,
  compiledAddress,
  directTargetSlug,
  resolveIntegrationTarget,
  targetCellSupport,
  targetFromEnvironment,
  verifiedLocalRouterTarget,
};
