import { commandName } from './command-name.js';

export type ExitCode = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

export class CliError extends Error {
  constructor(readonly exitCode: Exclude<ExitCode, 0>, readonly code: string, readonly hint: string, readonly fix: string) {
    super(hint);
  }
}

export function usageError(hint: string, fix = `Run ${commandName} <command> --help for accepted input.`): CliError {
  return new CliError(2, 'USAGE', hint, fix);
}

export function errorOutput(error: unknown): { exitCode: ExitCode; text: string } {
  const safe = error instanceof CliError ? error : new CliError(1, 'INTERNAL',
    'An unexpected local failure occurred.', 'Retry with safe input; report the command path without credentials if it persists.');
  return { exitCode: safe.exitCode, text: `${JSON.stringify({ error: { code: safe.code, hint: safe.hint, fix: safe.fix } })}\n` };
}
