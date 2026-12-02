// The verifier root's environment names, apart from `verifier-root.ts` so the
// test preload can pin them without loading the store and the engine behind it.

/**
 * Explicit root material. Set it to pin one verifier namespace across replicas
 * that share a store — every node must agree on the root, or a token minted on
 * one is rejected by the next. Also the hook tests use to stay off the real
 * state directory.
 */
export const VERIFIER_ROOT_ENV = 'TOKEDEX_VERIFIER_ROOT';

/** Where the root lives: `<configDir>/auth/`, beside the store it protects. */
export const VERIFIER_ROOT_DIR_ENV = 'TOKEDEX_VERIFIER_ROOT_DIR';
