import type { MatrixCell as MatrixCellType } from "../matrix/cells.ts";
import type { CapturedProcessOutput } from "./process.ts";
import type { CodexSeed } from "../config/compaction.ts";
import type { HeadlessAgentClient } from "../matrix/dimensions.ts";

export type MatrixCell = MatrixCellType;
export type ClientTools = {
  codexBin: string;
  claudeBin: string;
  copilotBin: string;
  /** Each headless agent's binary, as clientBinaries resolves it. */
  headlessAgentBins?: Readonly<Record<HeadlessAgentClient, string>>;
  stirrupPython: string;
  temporaryRoot: string;
};
/**
 * What an agent's setup says of its model, as the dashboard's generated one
 * does: the limits and thinking efforts the gateway lists for it.
 */
export type ModelSettings = {
  /** The fidelity policy it asks for; with none, the gateway's default. */
  fidelity?: "best_effort";
  /** The thinking efforts the agent may offer, and the one it starts at. */
  efforts: readonly string[];
  effort?: string;
  adaptiveThinking: boolean;
  /** The reasoning summary to ask for; `none` where the model takes none. */
  reasoningSummary: string;
  maxOutputTokens?: number;
  /** Codex offers its sub-agents, which it lists behind a tool search on the models it knows. */
  subAgents: boolean;
  /** The deployment needs an explicit choice whenever tools are offered. */
  requiresExplicitToolChoice?: true;
};

export type ExecutionContext = ClientTools & {
  captureClaudeOutput?: (
    cell: MatrixCell,
    output: CapturedProcessOutput,
  ) => Promise<void>;
  apiKey: string;
  baseUrl: string;
  contextWindow: number;
  advertisedContextWindow?: number;
  toolCustodyWitnessOrigin?: string;
  reasoningEffort?: string;
  /** Only the live sweep's: a fixture's agents run with the suite's own. */
  modelSettings?: ModelSettings;
  /** A missed live shell turn can retry by reading its output from a file. */
  retryShellReadback?: true;
  /** Random value available only by reading the live smoke test’s workspace. */
  toolReceipt?: string;
  signal?: AbortSignal;
  allowLocalProvider?: boolean;
  mockReplayDiagnostics?: boolean;
  routerTarget?: boolean;
  requestHeaders: Record<string, string>;
  autoCompactTokenLimit?: number;
  compactionSeedRepetitions?: Record<string, readonly number[]>;
  /** How a Codex compaction cell's seed turn reads its padding. */
  codexSeed?: CodexSeed;
  /**
   * On a compiled route, the fidelity policy the serving deployment admits
   * for the cell's requested one, which its response must echo.
   */
  fidelityEcho?: (deploymentId: string | undefined) => string | undefined;
};
/**
 * One pinned client: an npm package, a Python package installed as a uv
 * tool, or a released binary checked against its SHA-256 per architecture.
 */
export type ClientPin = {
  source: "npm" | "pypi" | "binary";
  package: string;
  version: string;
  /** The command the client installs. */
  bin: string;
  url?: string;
  sha256?: Readonly<Record<string, string>>;
};
export type ClientPins = Record<string, ClientPin>;
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export { isRecord };
