import { randomInt } from "node:crypto";
import { chmod, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { TOOL_MARKER } from "../config/markers.ts";
import {
  COMPACTION_OUTPUT_LIMIT_BYTES,
  PROCESS_TIMEOUT_MS,
} from "../config/timeouts.ts";
import { MatrixError } from "../errors.ts";
import {
  HEADLESS_AGENT_CLIENTS,
  isHeadlessAgentClient,
  type HeadlessAgentClient,
} from "../matrix/dimensions.ts";
import {
  boundedClientEvidence,
  eventLabel,
  jsonEvents,
} from "../scenarios/agent-events.ts";
import { toolPrompt } from "../scenarios/prompts.ts";
import { runAcpPrompt } from "./acp.ts";
import { egressFailure, startEgressGuard } from "./codex-egress.ts";
import { evidenceReading, outputCap, setupHeader } from "./environment.ts";
import { headlessAgentBin } from "./headless-agent-bins.ts";
import {
  clineSteps,
  deepseekSteps,
  grokSteps,
  headlessAgentEvidence,
  kimiSteps,
  mirrorSteps,
  opencodeSteps,
  piSteps,
  stepEvents,
  vibeSteps,
  type AgentStep,
} from "./headless-agent-evidence.ts";
import { runProcess, smokeEnvironment } from "./process.ts";
import type { ExecutionContext, MatrixCell, ModelSettings } from "./types.ts";

/** The output budget a fixture cell's agent states for its model. */
const MAX_OUTPUT_TOKENS = 4096;
/** What Mirror and DeepSeek Harness each ask for when told no output budget. */
const MIRROR_OUTPUT_TOKENS = 64_000;
const DEEPSEEK_OUTPUT_TOKENS = 128_000;
const PI_THINKING_LEVELS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

type AgentSetup = {
  cell: MatrixCell;
  context: ExecutionContext;
  home: string;
  workspace: string;
  /** The gateway's OpenAI-style base URL, through the cell's request budget. */
  apiBase: string;
  /** A loopback URL that refuses every request: the egress guard's. */
  refusingBase: string;
  /** A name for the cell's model where a config key cannot hold a slash. */
  alias: string;
};

type HeadlessAgent = {
  /** Files written under the throwaway home before the run. */
  files?: (setup: AgentSetup) => Record<string, string>;
  /** Variables beyond the shared ones: setup, telemetry and update switches. */
  environment?: (setup: AgentSetup) => Record<string, string>;
  args: (setup: AgentSetup, prompt: string) => string[];
  /** The agent serves the Agent Client Protocol on stdio instead of printing. */
  acp?: true;
  steps: (output: string) => AgentStep[];
  /**
   * The answer the run accepts after the tool. A finish-protocol agent
   * (Cline) answers with its finish call, which carries the marker.
   */
  accepts?: (answer: string, receipt?: string) => boolean;
  /** A command that stops what the agent leaves running, with its args. */
  cleanup?: (setup: AgentSetup) => string[];
};

const header = ({ cell, context }: AgentSetup) => setupHeader(cell, context);
const headers = (setup: AgentSetup) => Object.fromEntries([header(setup)]);
const toml = (value: string) => JSON.stringify(value);
const effortOf = ({ context }: AgentSetup) =>
  context.modelSettings?.effort ?? context.reasoningEffort;
/** The output budget an agent's model entry states, `undefined` to state none. */
const statedOutput = ({ context }: AgentSetup, fallback?: number) =>
  context.modelSettings === undefined
    ? MAX_OUTPUT_TOKENS
    : outputCap(context, fallback);
const openAiApi = (setup: AgentSetup) =>
  setup.cell.protocol === "responses" ? "responses" : "chat";

function opencodeReasoning(settings: ModelSettings | undefined) {
  return settings?.effort === undefined
    ? {}
    : {
        settings: { reasoningEffort: settings.effort },
        capabilities: {
          reasoning: { supported: true, effort: settings.efforts },
        },
      };
}

/** Told nothing, Mirror asks for the most thinking; `none` asks for none. */
const mirrorEffort = (setup: AgentSetup) => [
  "--reasoning-effort",
  effortOf(setup) ?? "none",
];

function deepseekEfforts({ context: { modelSettings } }: AgentSetup) {
  return modelSettings?.effort === undefined
    ? "false"
    : JSON.stringify(
        Object.fromEntries(
          modelSettings.efforts.map((effort) => [effort, effort]),
        ),
      );
}

function kimiModelEnvironment(setup: AgentSetup) {
  const settings = setup.context.modelSettings;
  const output = statedOutput(setup);
  return {
    ...(settings === undefined
      ? {}
      : { KIMI_MODEL_MAX_CONTEXT_SIZE: String(setup.context.contextWindow) }),
    ...(output === undefined
      ? {}
      : { KIMI_MODEL_MAX_OUTPUT_SIZE: String(output) }),
    ...(settings?.effort === undefined
      ? {}
      : { KIMI_MODEL_CAPABILITIES: "thinking" }),
  };
}

/** Pi offers every level it knows unless a model's entry rules some out. */
function piThinkingLevels(settings: ModelSettings | undefined) {
  return settings?.effort === undefined
    ? {}
    : {
        thinkingLevelMap: Object.fromEntries(
          PI_THINKING_LEVELS.map((level) => [
            level,
            settings.efforts.includes(level) ? level : null,
          ]),
        ),
      };
}

/**
 * Each agent configured as the dashboard's generated setup configures it,
 * pointed at the cell's gateway and model, with its own update checks,
 * telemetry and side requests (session titles, turn summaries) switched off
 * where it has a switch.
 */
const HEADLESS_AGENTS: Readonly<Record<HeadlessAgentClient, HeadlessAgent>> =
  Object.freeze({
    opencode: {
      files: (setup) => ({
        ".config/opencode/opencode.json": JSON.stringify({
          $schema: "https://opencode.ai/config.json",
          model: `tokedex/${setup.alias}`,
          // The title agent's request carries the prompt with no tools.
          agent: { title: { disable: true } },
          providers: {
            tokedex: {
              name: "Tokedex",
              env: ["TOKEDEX_API_KEY"],
              package:
                openAiApi(setup) === "responses"
                  ? "@opencode/ai/providers/openai-compatible/responses"
                  : "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: setup.apiBase },
              headers: headers(setup),
              ...(openAiApi(setup) === "responses"
                ? { body: { store: false } }
                : {}),
              models: {
                [setup.alias]: {
                  modelID: setup.cell.slug,
                  name: setup.cell.slug,
                  ...opencodeReasoning(setup.context.modelSettings),
                  limit: {
                    context: setup.context.contextWindow,
                    output: statedOutput(setup),
                  },
                },
              },
            },
          },
        }),
      }),
      environment: () => ({
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
      }),
      args: (_setup, prompt) => [
        "run",
        "--standalone",
        "--auto",
        "--format",
        "json",
        prompt,
      ],
      steps: opencodeSteps,
    },
    pi: {
      files: (setup) => ({
        ".pi/agent/models.json": JSON.stringify({
          providers: {
            tokedex: {
              name: "Tokedex",
              baseUrl: setup.apiBase,
              api:
                openAiApi(setup) === "responses"
                  ? "openai-responses"
                  : "openai-completions",
              apiKey: "$TOKEDEX_API_KEY",
              headers: headers(setup),
              ...(openAiApi(setup) === "chat"
                ? {
                    compat: {
                      supportsStore: false,
                      supportsReasoningEffort: true,
                      thinkingFormat: "openai",
                    },
                  }
                : {}),
              models: [
                {
                  id: setup.cell.slug,
                  name: setup.cell.slug,
                  reasoning: effortOf(setup) !== undefined,
                  ...piThinkingLevels(setup.context.modelSettings),
                  contextWindow: setup.context.contextWindow,
                  maxTokens: statedOutput(setup),
                },
              ],
            },
          },
        }),
      }),
      args: (setup, prompt) => [
        "--provider",
        "tokedex",
        "--model",
        setup.cell.slug,
        ...(effortOf(setup) === undefined
          ? []
          : ["--thinking", effortOf(setup)!]),
        ...(setup.context.modelSettings?.requiresExplicitToolChoice &&
        openAiApi(setup) === "chat"
          ? [
              "--tools",
              piShellReadback(setup) ? "bash,read" : "bash",
              "--extension",
              fileURLToPath(new URL("./pi-require-tool.mjs", import.meta.url)),
              ...(piShellReadback(setup)
                ? [
                    "--tool-sequence",
                    "bash,read",
                    "--system-prompt",
                    "Use bash to run the requested command. Read its output file with read, then copy its two lines verbatim as the final answer.",
                  ]
                : ["--answer-after-tool"]),
            ]
          : []),
        "--mode",
        "json",
        "-p",
        piShellReadback(setup)
          ? "Run this exact bash command: cat input.txt | tee output.txt. Then read output.txt. Answer with the four-digit code on the first line and the exact sentence on the second."
          : prompt,
      ],
      steps: piSteps,
    },
    "grok-build": {
      files: (setup) => ({
        ".grok/config.toml": [
          "[models]",
          `default = ${toml(setup.alias)}`,
          // Grok titles every session from its first prompt, with no switch
          // to stop it, through its session_summary model. That model points
          // at a loopback URL that refuses it, so the title falls back to
          // Grok's own and the gateway sees only the tool turn.
          'session_summary = "session-title"',
          `image_description = ${toml(setup.alias)}`,
          ...(setup.context.modelSettings?.effort === undefined
            ? []
            : [
                `default_reasoning_effort = ${toml(setup.context.modelSettings.effort)}`,
              ]),
          "",
          `[model.${toml(setup.alias)}]`,
          `model = ${toml(setup.cell.slug)}`,
          'name = "Tokedex"',
          `base_url = ${toml(setup.apiBase)}`,
          `api_backend = ${toml(openAiApi(setup) === "responses" ? "responses" : "chat_completions")}`,
          'reasoning_summary = "none"',
          ...(setup.context.modelSettings?.maxOutputTokens !== undefined
            ? [`max_completion_tokens = ${String(statedOutput(setup))}`]
            : []),
          ...(setup.context.modelSettings?.effort === undefined
            ? []
            : [
                `reasoning_efforts = ${JSON.stringify(setup.context.modelSettings.efforts)}`,
              ]),
          'env_key = "TOKEDEX_API_KEY"',
          `extra_headers = { ${header(setup).map(toml).join(" = ")} }`,
          "",
          '[model."session-title"]',
          'model = "session-title"',
          `base_url = ${toml(setup.refusingBase)}`,
          'api_backend = "chat_completions"',
          'env_key = "TOKEDEX_API_KEY"',
          "",
        ].join("\n"),
      }),
      environment: () => ({
        GROK_DISABLE_AUTOUPDATER: "1",
        GROK_TELEMETRY_ENABLED: "0",
        GROK_TITLE_REFRESH: "0",
        GROK_TURN_SUMMARY: "0",
      }),
      args: (_setup, prompt) => [
        "-p",
        prompt,
        "--always-approve",
        "--output-format",
        "stream-json",
      ],
      steps: grokSteps,
    },
    "kimi-code": {
      files: (setup) => ({
        ".kimi-code/config.toml": [
          "[thinking]",
          `enabled = ${String(effortOf(setup) !== undefined)}`,
          ...(effortOf(setup) === undefined
            ? []
            : [`effort = ${toml(effortOf(setup)!)}`]),
          "",
        ].join("\n"),
      }),
      environment: (setup) => ({
        KIMI_CODE_CUSTOM_HEADERS: header(setup).join(": "),
        KIMI_CODE_NO_AUTO_UPDATE: "1",
        KIMI_DISABLE_TELEMETRY: "1",
        KIMI_MODEL_API_KEY: setup.context.apiKey,
        // Kimi's Anthropic client appends /v1 itself.
        KIMI_MODEL_BASE_URL:
          setup.cell.protocol === "messages"
            ? setup.context.baseUrl
            : setup.apiBase,
        KIMI_MODEL_NAME: setup.cell.slug,
        KIMI_MODEL_PROVIDER_TYPE:
          setup.cell.protocol === "messages" ? "anthropic" : "openai_responses",
        ...kimiModelEnvironment(setup),
      }),
      args: (_setup, prompt) => [
        "-p",
        prompt,
        "--output-format",
        "stream-json",
      ],
      steps: kimiSteps,
    },
    "mistral-vibe": {
      files: (setup) => ({
        ".vibe/config.toml": [
          `active_model = ${toml(setup.alias)}`,
          "",
          "[[providers]]",
          'name = "tokedex"',
          `api_base = ${toml(setup.apiBase)}`,
          'api_key_env_var = "TOKEDEX_API_KEY"',
          'api_style = "openai-responses"',
          'backend = "generic"',
          `extra_headers = { ${header(setup).map(toml).join(" = ")} }`,
          "",
          "[[models]]",
          `name = ${toml(setup.cell.slug)}`,
          'provider = "tokedex"',
          `alias = ${toml(setup.alias)}`,
          ...(setup.context.modelSettings?.effort === undefined
            ? []
            : [`thinking = ${toml(setup.context.modelSettings.effort)}`]),
          "",
        ].join("\n"),
      }),
      args: (_setup, prompt) => [
        "-p",
        prompt,
        "--auto-approve",
        "--output",
        "json",
      ],
      steps: vibeSteps,
    },
    "deepseek-harness": {
      files: (setup) => ({
        ".dsh/tokedex.patch.yml": [
          "- id: llm-pi-ai",
          "  config:",
          "    providers:",
          "      tokedex:",
          `        api: ${openAiApi(setup) === "responses" ? "openai-responses" : "openai-completions"}`,
          `        baseURL: ${toml(setup.apiBase)}`,
          ...(openAiApi(setup) === "chat"
            ? [
                "        compat:",
                "          supportsStore: false",
                "          supportsReasoningEffort: true",
                "          thinkingFormat: openai",
              ]
            : []),
          "        apiKeyEnv: TOKEDEX_API_KEY",
          "        headers:",
          `          ${header(setup)[0]}: ${toml(header(setup)[1])}`,
          "        models:",
          `          - id: ${toml(setup.cell.slug)}`,
          `            contextWindow: ${String(setup.context.contextWindow)}`,
          `            maxTokens: ${String(statedOutput(setup, DEEPSEEK_OUTPUT_TOKENS))}`,
          `            reasoningEfforts: ${deepseekEfforts(setup)}`,
          // The session title's request carries the prompt with no tools.
          "- id: session-title-llm",
          "  disabled: true",
          "- id: agent-default-model",
          "  config:",
          "    provider: tokedex",
          `    model: ${toml(setup.cell.slug)}`,
          ...(setup.context.modelSettings?.effort === undefined
            ? []
            : [`    reasoningEffort: ${setup.context.modelSettings.effort}`]),
          "",
        ].join("\n"),
      }),
      environment: () => ({ DSH_TELEMETRY_DISABLED: "1" }),
      args: (setup, prompt) => [
        "headless",
        "--patch",
        join(setup.home, ".dsh/tokedex.patch.yml"),
        "--approval-policy",
        "never",
        "--permission-mode",
        "workspace-write",
        "--json",
        prompt,
      ],
      steps: deepseekSteps,
    },
    mirror: {
      files: (setup) => ({
        ".mirror/config.json": JSON.stringify({
          usage_warning_acknowledged: true,
          analytics_notice_shown: true,
          trusted_directories: [setup.workspace],
        }),
      }),
      // Mirror reads the key of the API it speaks, and takes no headers, so
      // its requests carry no fidelity policy and get the gateway's default.
      // In acp mode it also lists that API's models from the provider's own
      // base URL, not --base-url; that listing points at the guard, which
      // refuses it, and Mirror offers its default model instead.
      environment: (setup) => {
        const provider =
          openAiApi(setup) === "responses" ? "OPENAI" : "OPENROUTER";
        return {
          [`${provider}_API_KEY`]: setup.context.apiKey,
          [`${provider}_BASE_URL`]: setup.refusingBase,
        };
      },
      args: (setup) => [
        "--no-update",
        "--api",
        openAiApi(setup) === "responses"
          ? "openai-responses"
          : "openai-chat-completions",
        "--base-url",
        setup.apiBase,
        "--model",
        setup.cell.slug,
        "--context-window",
        String(setup.context.contextWindow),
        "--max-tokens",
        String(statedOutput(setup, MIRROR_OUTPUT_TOKENS)),
        ...mirrorEffort(setup),
        "--approval-mode",
        "bypass",
        "acp",
      ],
      acp: true,
      steps: mirrorSteps,
      // Each home starts Mirror's shared backend, which outlives the run.
      cleanup: () => ["daemon", "stop"],
    },
    cline: {
      files: (setup) => ({
        ".cline/data/settings/providers.json": JSON.stringify({
          version: 1,
          lastUsedProvider: "openai-compatible",
          providers: {
            "openai-compatible": {
              settings: {
                provider: "openai-compatible",
                apiKey: setup.context.apiKey,
                model: setup.cell.slug,
                baseUrl: setup.apiBase,
                headers: headers(setup),
              },
              updatedAt: new Date(0).toISOString(),
              tokenSource: "manual",
            },
          },
        }),
      }),
      environment: () => ({
        CLINE_NO_AUTO_UPDATE: "1",
        CLINE_TELEMETRY_DISABLED: "1",
        DO_NOT_TRACK: "1",
        // Cline polls PostHog for feature flags whatever the telemetry
        // switches say; this variable, read nowhere else, swaps that poll
        // for flags it keeps on the machine.
        E2E_TEST: "true",
      }),
      args: (setup, prompt) => [
        "--json",
        ...(setup.context.modelSettings?.effort === undefined
          ? []
          : ["--thinking", setup.context.modelSettings.effort]),
        prompt,
      ],
      steps: clineSteps,
      accepts: (submission, receipt) =>
        submission.includes(receipt ?? TOOL_MARKER),
    },
  });

/**
 * Let the cell's cleanup remove the home: Mistral Vibe unpacks its plugins
 * into read-only directories there.
 */
export async function makeTreeWritable(root: string) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  for (const entry of entries)
    if (entry.isDirectory())
      await chmod(join(entry.parentPath, entry.name), 0o700);
}

function piShellReadback(setup: AgentSetup) {
  return (
    setup.cell.client === "pi" &&
    setup.context.retryShellReadback === true &&
    setup.context.modelSettings?.requiresExplicitToolChoice === true &&
    openAiApi(setup) === "chat"
  );
}

/**
 * Run one headless agent's tool turn against the cell's gateway. Its home
 * is the cell's throwaway one; outbound traffic outside loopback goes
 * through a guard that refuses it, and a run that tried any fails the cell,
 * as Codex's does.
 */
async function executeHeadlessAgent(
  client: HeadlessAgentClient,
  cell: MatrixCell,
  context: ExecutionContext,
  home: string,
  workspace: string,
) {
  const agent = HEADLESS_AGENTS[client];
  const bin = headlessAgentBin(client, context);
  const egress = await startEgressGuard(context.baseUrl);
  const setup: AgentSetup = {
    cell,
    context,
    home,
    workspace,
    apiBase: `${context.baseUrl}/v1`,
    refusingBase: `${egress.environment.HTTP_PROXY}/v1`,
    alias: cell.slug.replace(/[^a-z0-9]+/giu, "-"),
  };
  // A retry asks for a value absent from the prompt. Reading a guessed file
  // or repeating the user's words cannot satisfy the final answer.
  const receipt = piShellReadback(setup)
    ? String(randomInt(1_000, 10_000))
    : context.toolReceipt;
  const shellAnswer = `${receipt ?? ""}\n97 is prime.\n`;
  if (piShellReadback(setup))
    await writeFile(join(workspace, "input.txt"), shellAnswer, { mode: 0o600 });
  for (const [file, contents] of Object.entries(agent.files?.(setup) ?? {})) {
    const path = join(home, file);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, contents, { mode: 0o600 });
  }
  const env = {
    ...smokeEnvironment(),
    ...egress.environment,
    HOME: home,
    NODE_USE_ENV_PROXY: "1",
    TOKEDEX_API_KEY: context.apiKey,
    ...agent.environment?.(setup),
  };
  const options = {
    cwd: workspace,
    env,
    processTimeoutMs: PROCESS_TIMEOUT_MS,
    // Pi emits a JSON update for every token, including thinking tokens.
    ...(client === "pi" && context.modelSettings?.requiresExplicitToolChoice
      ? { maxOutputBytes: COMPACTION_OUTPUT_LIMIT_BYTES }
      : {}),
    secrets: [context.apiKey],
    signal: context.signal,
  };
  const run = () =>
    agent.acp
      ? runAcpPrompt(bin, agent.args(setup, toolPrompt(context.toolReceipt)), {
          ...options,
          prompt: toolPrompt(context.toolReceipt),
        })
      : runProcess(
          bin,
          agent.args(setup, toolPrompt(context.toolReceipt)),
          options,
        );
  const cleanup = agent.cleanup?.(setup);
  const stopAgent = async () => {
    if (cleanup !== undefined)
      await runProcess(bin, cleanup, { ...options, processTimeoutMs: 30_000 });
  };
  let output: string;
  try {
    output = (await run()).output;
  } catch (error) {
    // The run's own failure is the cell's; a cleanup failure after it adds
    // nothing to it.
    await stopAgent().catch(() => undefined);
    throw error;
  } finally {
    await egress.stop();
    await makeTreeWritable(home);
  }
  await stopAgent();
  // A request the setup itself points at the guard (refusingBase) arrives in
  // path form; one proxied out names its host.
  const escaped = egressFailure(
    client,
    egress.attempts().filter((attempt) => !attempt.startsWith("/")),
  );
  if (escaped !== undefined)
    throw new MatrixError(escaped, {
      classification: "client_execution_failure",
      clientOutput: escaped,
      gatewayAttempted: true,
    });
  if (
    piShellReadback(setup) &&
    (await readFile(join(workspace, "output.txt"), "utf8").catch(() => "")) !==
      shellAnswer
  )
    throw new MatrixError(
      "Pi did not write the shell result it was asked to read back",
    );
  const steps = agent.steps(output);
  const { toolObserved, finalAnswerObserved } = headlessAgentEvidence(
    steps,
    agent.accepts,
    evidenceReading(context),
    receipt,
  );
  // The client's own events where it prints JSON lines; Vibe prints one
  // document, so its steps stand in.
  const printed = jsonEvents(output);
  const events = printed.length > 0 ? printed : stepEvents(steps);
  if (!toolObserved || !finalAnswerObserved)
    throw new MatrixError(`${client} did not complete the required tool turn`, {
      clientOutput: boundedClientEvidence(
        client,
        "one successful marker tool run or its post-tool answer was absent",
        events,
        { tool_turn: toolObserved, final_answer: finalAnswerObserved },
      ),
    });
  return {
    assertions: { tool_observed: true, compaction_observed: false },
    client_events: events.map(eventLabel).filter(Boolean),
  };
}

export { HEADLESS_AGENT_CLIENTS, executeHeadlessAgent, isHeadlessAgentClient };
