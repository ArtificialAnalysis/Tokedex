import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunControllerV2 } from './run-controller-v2.js';
import { createFinalEvidenceV2 } from './run-controller-v2.js';
import { persistFinalEvidenceV2, type FinalEvidenceDestinationV2 } from './evidence-persistence-v2.js';

const clientFailureCodes = [
  'client-output-format-invalid', 'client-review-semantics-invalid', 'client-native-evidence-invalid',
  'client-review-history-invalid', 'client-review-tool-use-invalid', 'client-process-timeout',
  'client-process-interrupted', 'client-process-start-failed', 'client-process-output-limit',
  'client-process-exit-failed', 'client-or-controller-rejected',
] as const;
export type ClientReviewFailureCodeV2 = typeof clientFailureCodes[number];
export type ClientReviewProfileV2 = 'image' | 'text-tools';

/** Only closed categories escape; never retain process output or error prose. */
export function classifyClientReviewFailureV2(error: unknown, oracleCode?: unknown): ClientReviewFailureCodeV2 {
  if (typeof oracleCode === 'string' && clientFailureCodes.includes(oracleCode as ClientReviewFailureCodeV2)) return oracleCode as ClientReviewFailureCodeV2;
  if (error instanceof Error && error.name === 'AgentCliSmokeError') {
    if (error.message.endsWith(' timed out')) return 'client-process-timeout';
    if (error.message.endsWith(' was interrupted')) return 'client-process-interrupted';
    if (error.message.startsWith('could not start ')) return 'client-process-start-failed';
    if (error.message.endsWith(' exceeded the bounded smoke output limit')) return 'client-process-output-limit';
    return 'client-process-exit-failed';
  }
  return 'client-or-controller-rejected';
}

/** Call only after owned client cleanup and request drain. The summary is diagnostic,
 * never substitute acceptance evidence. A secondary evidence failure cannot hide
 * the original closed client failure or fabricate controller counts. */
export async function finalizeClientReviewEvidenceV2(input: {
  readonly controller?: RunControllerV2;
  readonly destination: FinalEvidenceDestinationV2;
  readonly directory: string;
  readonly sourceCommit: string;
  readonly clientFailure: ClientReviewFailureCodeV2 | null;
  readonly completedTurns: number | null;
  readonly temporaryClientStateRemoved: boolean;
  readonly ownedProcessCleanup: 'verified' | 'unknown';
  /** Omitted only for existing image-profile callers. */
  readonly reviewProfile?: ClientReviewProfileV2;
}) {
  const reviewProfile = input.reviewProfile === undefined ? 'image' : input.reviewProfile;
  if (typeof input.sourceCommit !== 'string' || typeof input.temporaryClientStateRemoved !== 'boolean' || !['verified', 'unknown'].includes(input.ownedProcessCleanup) || !['image', 'text-tools'].includes(reviewProfile) || !/^[0-9a-f]{40}$/u.test(input.sourceCommit) || (input.clientFailure !== null && !clientFailureCodes.includes(input.clientFailure)) ||
    (input.completedTurns !== null && (!Number.isSafeInteger(input.completedTurns) || input.completedTurns < 0 || input.completedTurns > 3))) throw new Error('invalid closed client summary');
  let evidencePath: string | null = null;
  let counts: Readonly<{ reserved: number; attempted: number; settled: number }> | null = null;
  let evidenceFailure: 'controller-unavailable' | 'controller-finalization-failed' | 'controller-evidence-persistence-failed' | null = input.controller === undefined ? 'controller-unavailable' : null;
  if (input.controller !== undefined) {
    let phase: 'controller-finalization-failed' | 'controller-evidence-persistence-failed' = 'controller-finalization-failed';
    try {
      input.controller.finalize();
      const evidence = createFinalEvidenceV2(input.controller);
      phase = 'controller-evidence-persistence-failed';
      evidencePath = await persistFinalEvidenceV2({ destination: input.destination, evidence });
      counts = Object.freeze({ reserved: evidence.reservedCalls, attempted: evidence.attemptedCalls, settled: evidence.settledCalls });
    } catch { evidenceFailure = phase; }
  }
  const summary = Object.freeze({ scope: 'client-review-execution-summary-not-acceptance', sourceCommit: input.sourceCommit,
    reviewProfile, clientFailure: input.clientFailure, evidenceFailure, counts, evidencePath, completedTurns: input.completedTurns,
    temporaryClientStateRemoved: input.temporaryClientStateRemoved, ownedProcessCleanup: input.ownedProcessCleanup });
  await mkdir(input.directory, { recursive: true, mode: 0o700 });
  const summaryPath = join(input.directory, 'client-review-summary.json');
  await writeFile(summaryPath, `${JSON.stringify(summary)}\n`, { flag: 'wx', mode: 0o600 });
  return Object.freeze({ summary, summaryPath });
}
