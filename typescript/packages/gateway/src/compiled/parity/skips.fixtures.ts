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

const customToolCases = (...names: readonly string[]): readonly string[] => names.map((name) => `custom-provider-custom-tools/${name}-best-effort`);

export const SKIPS: readonly SkipRule[] = (['python', 'rust'] as const).flatMap((language) => [
  {
    language, ledger: 'custom-tool-cache-marker',
    reason: 'TypeScript puts the automatic Messages cache marker on the last function tool; this SDK also caches a custom tool sent as one',
    cases: customToolCases('chat-to-anthropic-messages', 'responses-to-anthropic-messages'),
  },
  {
    language, ledger: 'gemini-custom-call-id',
    reason: "TypeScript gives a Gemini custom call an id of its own on Chat Completions; this SDK returns Gemini's id",
    cases: customToolCases('chat-to-google-generate-content'),
  },
]);
