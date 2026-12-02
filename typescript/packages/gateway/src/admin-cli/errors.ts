import { BIN } from './commands.js';

export type AdminExitCode = 1 | 2 | 3 | 4 | 5 | 6 | 7;

/** A refusal with its exit code and the `{error:{code,hint,fix}}` envelope's text, which never carries input values. */
export class AdminCliError extends Error {
  constructor(readonly exitCode: AdminExitCode, readonly code: string, readonly hint: string, readonly fix: string) {
    super(hint);
    this.name = 'AdminCliError';
  }
}

export function usageError(hint: string, fix = `Run ${BIN} <command> --help for accepted input.`): AdminCliError {
  return new AdminCliError(2, 'USAGE', hint, fix);
}

/** The envelope for any failure; an unexpected one says nothing of its cause. */
export function errorEnvelope(error: unknown): { readonly exitCode: AdminExitCode; readonly text: string } {
  const safe = error instanceof AdminCliError ? error : new AdminCliError(1, 'INTERNAL',
    'An unexpected local failure occurred.', 'Inspect gateway state with a list or status command before repeating any write.');
  return { exitCode: safe.exitCode, text: `${JSON.stringify({ error: { code: safe.code, hint: safe.hint, fix: safe.fix } })}\n` };
}
