// The server-side text-capture switch. Text is captured only when this AND the
// request's `x-tokedex-trace-text` opt-in are on,
// whichever destination receives it: the embedded store or an OTLP drain.
export const TEXT_CAPTURE_ENV_VAR = 'TOKEDEX_OBSERVABILITY_TEXT_CAPTURE';

export function serverTextCaptureFromEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env[TEXT_CAPTURE_ENV_VAR];
  return value !== undefined && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}
