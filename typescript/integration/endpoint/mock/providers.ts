// The provider-wire table (path matchers, auth swap, leak guards, model
// extraction) lives in @tokedex/llm-replay. What stays here is gateway
// policy: which wire each catalogue deployment actually emits.
import { PROVIDER_WIRES } from "@tokedex/llm-replay";
import { OPENAI_COMPATIBLE_HOSTS } from "@tokedex/openai-compatible";

export {
  LOCAL_PLACEHOLDER,
  PROVIDER_WIRES,
  matchProviderWire,
} from "@tokedex/llm-replay";

/**
 * The provider wire a deployment emits for an inbound public protocol. The
 * inbound protocol never reaches the provider: the router decodes to its IR
 * and re-encodes in the deployment provider's native shape. For OpenAI the
 * wire is a property of the GATEWAY VARIANT, not the protocol: the managed worker
 * posts the Responses API on every inbound protocol (verified by recording:
 * a full non-agent record run produced /v1/responses traffic only), while
 * the self-host gateway and the engine loopback keep Chat Completions
 * upstream. `openaiWire` comes from the target's capability descriptor.
 * `canonicalResponses` marks a Responses request to an OpenAI-only Group on a
 * target that serves it canonically, which posts Responses on every target.
 */
function wireForProtocol(
  provider: string,
  protocol: string,
  openaiWire = "responses",
  canonicalResponses = false,
) {
  if (provider === "openai") {
    return canonicalResponses && protocol === "responses"
      ? "responses"
      : openaiWire;
  }
  if (
    PROVIDER_WIRES.some(
      (entry) => entry.provider === provider && entry.wire === "messages",
    )
  )
    return "messages";
  if (provider === "google") return "generate-content";
  const host = OPENAI_COMPATIBLE_HOSTS.find(
    (entry) => entry.providerId === provider,
  );
  if (host !== undefined)
    return protocol !== "chat-completions" && "responses" in host
      ? "responses"
      : "chat-completions";
  throw new Error(`unknown provider ${provider}`);
}

export const COMPILED_NATIVE_WIRES: Readonly<Record<string, string>> =
  Object.freeze({
    "anthropic.messages": "messages",
    "google.generate-content": "generate-content",
    "openai.chat-completions": "chat-completions",
    "openai.responses": "responses",
  });

/**
 * The provider wire a compiled deployment emits. Compiled authority chooses
 * the provider dialect per client dialect (one model can post Chat
 * Completions from Chat and Responses from the other dialects), so the wire
 * follows the group; the recording is filed under the deployment's
 * provider, since xAI and Fireworks share OpenAI's wires.
 */
function compiledWire(deployment: {
  readonly providerId: string;
  readonly providerDialectId: string;
}) {
  const wire = COMPILED_NATIVE_WIRES[deployment.providerDialectId];
  const provider = deployment.providerId;
  if (
    wire === undefined ||
    !PROVIDER_WIRES.some(
      (entry) => entry.provider === provider && entry.wire === wire,
    )
  ) {
    throw new Error(
      `no loopback double for ${provider} on provider dialect ${deployment.providerDialectId}`,
    );
  }
  return { provider, wire };
}

/**
 * The replay provider a catalogue deployment reaches. A deployment on the
 * OpenAI-compatible adapter is named by its upstream host, not its adapter:
 * `api.x.ai` records as `xai`, `api.fireworks.ai` as `fireworks`.
 */
function replayProvider(deployment: {
  readonly provider: string;
  readonly base_url?: string | undefined;
}) {
  if (deployment.provider !== "openai-compatible") return deployment.provider;
  const host =
    deployment.base_url === undefined
      ? undefined
      : new URL(deployment.base_url).host;
  const entry = PROVIDER_WIRES.find(
    (candidate) => new URL(candidate.upstreamBase).host === host,
  );
  if (entry === undefined)
    throw new Error(
      `no replay wire serves ${deployment.base_url ?? "an OpenAI-compatible deployment without a base_url"}`,
    );
  return entry.provider;
}

export { compiledWire, replayProvider, wireForProtocol };
