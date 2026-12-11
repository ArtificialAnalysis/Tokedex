import type { CodexCompaction } from "./clients/codex-rollout.ts";
import type { ClaudeSeedEvidence } from "./clients/claude-seed.ts";
import type { ProbeResponse } from "./run/types.ts";
import type { Route } from "./report/types.ts";

class EndpointIntegrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EndpointIntegrationError";
  }
}

class MatrixError extends Error {
  declare details: MatrixErrorDetails;

  constructor(message: string, details: MatrixErrorDetails = {}) {
    super(message);
    this.name = "MatrixError";
    this.details = details;
  }
}

export type MatrixErrorDetails = {
  body?: string;
  /**
   * The classification of a failure the harness itself detected, such as a
   * client guard tripping. It is used as is, before anything is inferred
   * from output or status.
   */
  classification?: "client_execution_failure" | "client_compaction_unavailable";
  clientCompactions?: readonly CodexCompaction[];
  clientOutput?: string;
  clientSeed?: ClaudeSeedEvidence;
  gatewayAttempted?: boolean;
  providerDispatched?: boolean;
  response?: ProbeResponse;
  route?: Route;
  status?: number;
};

export { EndpointIntegrationError, MatrixError };
