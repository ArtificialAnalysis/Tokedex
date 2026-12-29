// Recorded parity differences: a language that does not run a case, or one
// mode of it, labels the difference and says why. The reference writes these
// into the case files; each SDK driver honours its own.
import type { Language, Mode } from '../../../../sdk/src/parity.fixtures.js';

export interface SkipRule {
  readonly language: Language;
  /** A short label for the recorded difference. */
  readonly ledger: string;
  readonly reason: string;
  /** The modes skipped; every mode when absent. */
  readonly modes?: readonly Mode[];
  readonly cases: readonly string[];
}

export const SKIPS: readonly SkipRule[] = [];
