// This is a replay-contract fact, deliberately not a provider or model
// heuristic. The reviewed Google tool-state contract is the only current
// contract that authorizes retention beyond the generic five-minute lease.
const GOOGLE_GENERATE_CONTENT_REPLAY_CONTRACT_ID = 'google.generate-content.replay.v1';

const GOOGLE_GENERATE_CONTENT_REPLAY_RETENTION_MS = 24 * 60 * 60_000;

export function assertReplayRetentionContract(operation: {
  readonly replayContractId: string;
  readonly replayRetentionMs?: number | undefined;
}, label: string): void {
  if (operation.replayContractId === GOOGLE_GENERATE_CONTENT_REPLAY_CONTRACT_ID) {
    if (operation.replayRetentionMs !== GOOGLE_GENERATE_CONTENT_REPLAY_RETENTION_MS) {
      throw new Error(`${label} must retain ${GOOGLE_GENERATE_CONTENT_REPLAY_CONTRACT_ID} for ${GOOGLE_GENERATE_CONTENT_REPLAY_RETENTION_MS}ms`);
    }
    return;
  }
  if (operation.replayRetentionMs !== undefined) {
    throw new Error(`${label} assigns replay retention to an unreviewed replay contract`);
  }
}
