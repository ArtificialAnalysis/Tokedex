import {
  HEADLESS_AGENT_CLIENTS,
  type HeadlessAgentClient,
} from "../matrix/dimensions.ts";

/**
 * The binary pins.json names for each headless agent, and the variable that
 * may override it. Kept apart from the agents' setups so that reading a
 * version does not load the code that runs them.
 */
const HEADLESS_AGENT_BINS: Readonly<
  Record<HeadlessAgentClient, { bin: string; binVariable: string }>
> = Object.freeze({
  opencode: { bin: "opencode", binVariable: "AA_ROUTER_OPENCODE_BIN" },
  pi: { bin: "pi", binVariable: "AA_ROUTER_PI_BIN" },
  "grok-build": { bin: "grok", binVariable: "AA_ROUTER_GROK_BUILD_BIN" },
  "kimi-code": { bin: "kimi", binVariable: "AA_ROUTER_KIMI_CODE_BIN" },
  "mistral-vibe": { bin: "vibe", binVariable: "AA_ROUTER_MISTRAL_VIBE_BIN" },
  "deepseek-harness": {
    bin: "dsh",
    binVariable: "AA_ROUTER_DEEPSEEK_HARNESS_BIN",
  },
  mirror: { bin: "mirror", binVariable: "AA_ROUTER_MIRROR_BIN" },
  cline: { bin: "cline", binVariable: "AA_ROUTER_CLINE_BIN" },
});

/** Each agent's binary, with the overrides `environment` sets. */
function headlessAgentBins(
  environment: NodeJS.ProcessEnv,
): Readonly<Record<HeadlessAgentClient, string>> {
  return Object.freeze(
    Object.fromEntries(
      HEADLESS_AGENT_CLIENTS.map((client) => {
        const { bin, binVariable } = HEADLESS_AGENT_BINS[client];
        return [client, environment[binVariable] ?? bin];
      }),
    ) as Record<HeadlessAgentClient, string>,
  );
}

/**
 * The binary a run uses for `client`: the one its tools resolved, or, for
 * tools built without them, the process environment's.
 */
function headlessAgentBin(
  client: HeadlessAgentClient,
  tools: { headlessAgentBins?: Readonly<Record<HeadlessAgentClient, string>> },
) {
  return (
    tools.headlessAgentBins?.[client] ?? headlessAgentBins(process.env)[client]
  );
}

export { headlessAgentBin, headlessAgentBins };
