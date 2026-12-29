import type { LifecycleEvent, LifecycleObserver, RouterLifecycleEvent } from '../observers.js';
import type { RouterErrorData } from '../errors.js';
import type { CanonicalInput } from '../ir/request.js';
import type { InputItem } from '../ir/items.js';

// One-line-per-event console observer, so retry/failover activity is a
// one-liner opt-in: `createRouter({ ..., observers: [consoleObserver()] })`.
// The router stays silent unless this is passed explicitly.
//
// PRIVACY: observers see the full request/response, so every line here is
// built ONLY from our own error classification plus identifiers — provider,
// model, route ordinal, attempt, request ID, durations, token counts.
//
// `RouterErrorData.message` is NEVER printed, for ANY kind. Upstream prose
// quotes the credential a provider rejected (see the `clientSafeErrorMessage`
// doctrine in `errors.ts`), and `kind` is not a trust signal: an untyped throw
// from a provider is normalized into `Configuration/ProviderAuthorBug` with the
// original exception text embedded, and nothing stops a third-party provider
// constructing a `ConfigurationError` itself. Trust is taken only from a field
// explicitly contracted as safe — `clientSafeDetail` — never inferred from the
// kind that happens to carry a message.
//
// Identifiers reach the line through provider implementations, route config
// and call options, so they are attacker-influenced too: every free-form
// string is escaped and capped before interpolation, or a provider named
// "evil\nfake-line" would forge log entries.

/** Options for `consoleObserver`. */
export interface ConsoleObserverOptions {
  /** Line writer. Defaults to `console.error` (keeps app stdout clean). */
  readonly log?: (line: string) => void;
  /**
   * Also print the quiet stages (`pre-submit`, `stream-start`, `chunk`,
   * `stream-end`). Default false: a happy call prints exactly two lines
   * (route-select + completion), so opting in doesn't flood the console
   * with per-delta noise.
   */
  readonly verbose?: boolean;
}

const PREFIX = '[tokedex]';
// Long enough for a provider's own diagnostic phrase to stay useful, short
// enough that one event can't scroll a terminal.
const MAX_DETAIL_CHARS = 200;
// Identifiers are short by nature; a longer one is malformed or hostile.
const MAX_FIELD_CHARS = 64;

/** Creates an observer that writes one line per event it prints, leaving out error messages and prompts. By default it prints only route selection, cache hits, errors, retries and completion. */
export function consoleObserver(opts: ConsoleObserverOptions = {}): LifecycleObserver {
  // `console.error` is universally available across Node/Deno/Bun/Workers
  // and adds the line terminator itself. Avoids depending on `process`
  // (not present in some Edge/Worker runtimes).
  const log = opts.log ?? ((line: string) => console.error(line));
  const verbose = opts.verbose ?? false;

  return function consoleLifecycleObserver(event: RouterLifecycleEvent): void {
    const line = formatEvent(event, verbose);
    if (line !== undefined) log(line);
  };
}

const QUIET_STAGES: ReadonlySet<LifecycleEvent['stage']> = new Set([
  'pre-submit',
  'stream-start',
  'chunk',
  'stream-end',
]);

function formatEvent(event: RouterLifecycleEvent, verbose: boolean): string | undefined {
  // `chunk` fires per delta on the streaming path, so bail before building any
  // string when the stage isn't going to be printed.
  if (!verbose && QUIET_STAGES.has(event.stage)) return undefined;

  // `routeIndex` is what separates a failover from a re-selection of the same
  // route when both routes carry the same provider and model. The identifiers
  // around it come from provider code and call options, so they are sanitized
  // rather than trusted; the numerics are minted by the runner.
  const target = `${safeField(event.providerName)}/${safeField(event.model)} route=${event.routeIndex} attempt=${event.attempt}`;
  const req = `req=${safeField(event.requestId)}`;
  switch (event.stage) {
    case 'route-select':
      return `${PREFIX} route-select ${target} ${req}`;
    case 'cache-lookup':
      return `${PREFIX} cache-hit ${target} ${req}`;
    case 'error':
      return `${PREFIX} error ${target} ${formatError(event.error)} ${Math.round(event.durationMs)}ms ${req}`;
    case 'retry-attempt':
      return `${PREFIX} retry ${target} backoff=${Math.round(event.backoffMs)}ms ${formatError(event.error)} ${req}`;
    case 'completion': {
      if ('protocol' in event) return formatCanonicalCompletion(event, target, req);
      const { finishReason, usage } = event.response;
      const tokens = `tokens=${usage.inputTokens}/${usage.outputTokens}`;
      return `${PREFIX} completion ${target} ${Math.round(event.durationMs)}ms finish=${safeField(String(finishReason))} ${tokens} ${req}`;
    }
    // Reached only when verbose — the quiet-stage guard above is the single
    // place that decides which stages print.
    case 'pre-submit':
      if ('protocol' in event) {
        const itemCount = canonicalInputCount(event.request.input);
        return `${PREFIX} pre-submit ${target} items=${itemCount} ${req}`;
      }
      return `${PREFIX} pre-submit ${target} messages=${event.request.messages.length} ${req}`;
    case 'stream-start':
      return `${PREFIX} stream-start ${target} ${req}`;
    case 'chunk':
      return `${PREFIX} chunk ${target} ${req}`;
    case 'stream-end':
      return `${PREFIX} stream-end ${target} ${req}`;
  }
}

function canonicalInputCount(input: CanonicalInput): number {
  if (typeof input === 'string') return 1;
  if (isInputItemArray(input)) return input.length;
  return input.type === 'prompt_batch' ? input.prompts.length : 1;
}

function isInputItemArray(input: CanonicalInput): input is readonly InputItem[] {
  return Array.isArray(input);
}

function formatCanonicalCompletion(
  event: Extract<RouterLifecycleEvent, { readonly protocol: 'responses'; readonly stage: 'completion' }>,
  target: string,
  req: string,
): string {
  const invocationUsage = event.result.invocation?.usage;
  let inputTokens = invocationUsage?.inputTokens ?? 0;
  let outputTokens = invocationUsage?.outputTokens ?? 0;
  if (invocationUsage === undefined) {
    for (const response of event.result.responses) {
      inputTokens += response.usage?.inputTokens ?? 0;
      outputTokens += response.usage?.outputTokens ?? 0;
    }
  }
  const response = event.result.responses[0];
  const finish = response?.termination?.reason ?? response?.status ?? 'unknown';
  const tokens = `tokens=${inputTokens}/${outputTokens}`;
  return `${PREFIX} completion ${target} ${Math.round(event.durationMs)}ms finish=${safeField(String(finish))} ${tokens} ${req}`;
}

// Publishes our own classification always, any `message` never — no matter
// which kind carries it.
//
// `Configuration.message` is NOT self-authored in general: `errorToData`
// funnels every untyped provider throw into `Configuration/ProviderAuthorBug`
// with the raw exception text interpolated, so `throw new Error(apiKey)` in a
// provider would land here. Third-party code can also construct and throw a
// `ConfigurationError` directly. Redaction is not attempted either — pattern
// matching secrets out of freeform text fails open on the first wording we did
// not predict; dropping fails closed. The full message still reaches the
// developer on the thrown error itself.
function formatError(data: RouterErrorData): string {
  // The only kind with no subkind; its `message` embeds the last error's
  // provider prose, so only the attempt count crosses.
  if (data.kind === 'AllRoutesFailed') return `AllRoutesFailed attempts=${data.attempts.length}`;

  const label = `${safeField(data.kind)}/${safeField(data.subkind)}`;
  if (data.kind !== 'Provider') return label;

  const status = typeof data.statusCode === 'number' ? ` status=${data.statusCode}` : '';
  // The one prose channel with an explicit safety contract: authored by the
  // provider client and free of upstream bytes by construction.
  const detail = data.clientSafeDetail !== undefined ? ` — ${safeDetail(data.clientSafeDetail)}` : '';
  return `${label}${status}${detail}`;
}

// Identifiers: same escaping as prose, tighter cap.
function safeField(text: string): string {
  return sanitize(text, MAX_FIELD_CHARS);
}

function safeDetail(text: string): string {
  return sanitize(text, MAX_DETAIL_CHARS);
}

// Escapes anything that could break the one-event-one-line guarantee or
// smuggle terminal control sequences into a log, then caps the result.
function sanitize(text: string, max: number): string {
  const escaped = text.replace(/[\u0000-\u001F\u007F-\u009F]/gu, (char) => {
    switch (char) {
      case '\n':
        return '\\n';
      case '\r':
        return '\\r';
      case '\t':
        return '\\t';
      default:
        return `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`;
    }
  });
  if (escaped.length <= max) return escaped;
  const capped = escaped.slice(0, max);
  // Cutting by UTF-16 units can land between a surrogate pair; a trailing lone
  // high surrogate is not a valid string on its own, so drop it.
  const truncated = /[\uD800-\uDBFF]$/u.test(capped) ? capped.slice(0, -1) : capped;
  return `${truncated}…`;
}
