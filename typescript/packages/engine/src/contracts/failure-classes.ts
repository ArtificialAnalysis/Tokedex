export type CompiledFailureClass = 'provider-unavailable' | 'rate-limited' | 'timeout' | 'transport-error';

/** Cross-model failure classes; only a ModelGroup moves on an upstream context-length refusal. */
export type ModelGroupFailureClass = CompiledFailureClass | 'context-length-exceeded';
