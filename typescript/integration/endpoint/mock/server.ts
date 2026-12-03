import { startMockProxy as startMockProxyCore } from "@tokedex/llm-replay";

import { appendEvidence } from "../report/evidence-store.ts";
import { classifyExchange } from "./classify.ts";
import type { replayProviderBindings } from "./replay-bindings.ts";
import { serveFixture } from "./template.ts";
import type { MockProxyOptions } from "@tokedex/llm-replay";

/**
 * The loopback provider double itself (record passthrough with auth swap and
 * teed recording, replay from fixtures) lives in @tokedex/llm-replay. This
 * binding supplies the suite's classifier, its serve templating (with
 * agent-tool retargeting), and the evidence store as the recording sink -
 * the store owns directory modes, redaction, and the fail-closed sanitize
 * pass, and every loaded key is redacted by value.
 */
async function startMockProxy(
  options: Omit<MockProxyOptions, "appendRecording" | "classify" | "serve"> & {
    readonly redactions?: readonly string[];
    /**
     * Explicit opt-in, run-mockgen's gateway record lane only: an xAI Responses
     * exchange is forwarded and recorded without its optional top-level
     * prompt_cache_key. The gateway sends there an owner-scoped affinity digest
     * that replay never reads (fixtures placeholder it) but that secret scanners
     * report, as they do the provider's echo of it. Nothing else changes.
     */
    readonly omitXaiResponsesPromptCacheHint?: boolean;
  },
) {
  const {
    redactions = [],
    omitXaiResponsesPromptCacheHint = false,
    ...proxyOptions
  } = options;
  if (omitXaiResponsesPromptCacheHint && options.mode !== "record")
    throw new Error("omitting the prompt cache hint is for record mode only");
  const beforeForward = proxyOptions.beforeForward;
  const proxy = await startMockProxyCore({
    ...proxyOptions,
    ...(omitXaiResponsesPromptCacheHint
      ? {
          beforeForward: (exchange) => {
            const decision = beforeForward?.(exchange);
            // Before reservation, forwarding and recording, which all read this body.
            if (
              decision === undefined &&
              exchange.provider === "xai" &&
              exchange.wire === "responses" &&
              typeof exchange.body.prompt_cache_key === "string"
            )
              delete exchange.body.prompt_cache_key;
            return decision;
          },
        }
      : {}),
    appendRecording: async (path, row, secrets) => {
      await appendEvidence(path, row, [...secrets, ...redactions]);
    },
    classify: classifyExchange,
    serve: serveFixture,
  });
  return Object.freeze({ ...proxy, mode: options.mode });
}

/** The maintained replay setup resolves reviewed templates to offline bindings. */
function startReplayProxy(
  options: Omit<Parameters<typeof startMockProxy>[0], "mode" | "providerWires">,
  bindings: ReturnType<typeof replayProviderBindings>,
) {
  return startMockProxy({
    ...options,
    mode: "replay",
    providerWires: bindings.providerWires,
  });
}

type EndpointMockProxy = Awaited<ReturnType<typeof startMockProxy>>;

export { startMockProxy, startReplayProxy };
export type { EndpointMockProxy };
