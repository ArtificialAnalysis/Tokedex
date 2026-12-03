import type { MatrixCell as MatrixCellType } from "../matrix/cells.ts";
import type { CapturedProcessOutput } from "./process.ts";
import type { CodexSeed } from "../config/compaction.ts";

export type MatrixCell = MatrixCellType;
export type ClientTools = {
  codexBin: string;
  claudeBin: string;
  copilotBin: string;
  stirrupPython: string;
  temporaryRoot: string;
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
export type ClientPins = Record<string, { package: string; version: string }>;
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export { isRecord };
