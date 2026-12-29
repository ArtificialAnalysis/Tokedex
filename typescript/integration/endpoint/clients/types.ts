import type { MatrixCell as MatrixCellType } from "../matrix/cells.ts";

export type MatrixCell = MatrixCellType;
export type ClientTools = {
  stirrupPython: string;
  temporaryRoot: string;
};
export type ExecutionContext = ClientTools & {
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
  /**
   * On a compiled route, the fidelity policy the serving deployment admits
   * for the cell's requested one, which its response must echo.
   */
  fidelityEcho?: (deploymentId: string | undefined) => string | undefined;
};
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export { isRecord };
