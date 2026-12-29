/**
 * How long a provider key stays out of use after its provider refuses it or
 * asks it to wait. Reviewed router policy for provider key pools: not a measured provider fact and not a catalogue field. Change a
 * value only together with that record.
 */
export const KEY_COOLDOWN_POLICY = Object.freeze({
  /** The first cooldown after an account, authentication or permission refusal. */
  refusalStepMs: 5 * 60_000,
  /** What the cooldown is multiplied by when the request that tries the key after it is refused again. */
  refusalStepFactor: 2,
  /** The longest cooldown a refusal sets. */
  refusalStepCapMs: 60 * 60_000,
  /** The longest a provider's retry-after is honoured for. */
  retryAfterCapMs: 5 * 60_000,
});
