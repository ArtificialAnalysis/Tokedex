// Finding a request by the id its response returned. The TypeScript gateway
// mints one UUID per request and returns it as `x-request-id`, `request-id`
// and `x-tokedex-request-id`, which the OpenAI and Anthropic SDKs show on an
// error as its `request_id`. People paste whatever they copied: the bare id,
// or the error line around it. A span imported over OTLP is recorded as
// `ingest:<the sender's id>`, which need not be a UUID.

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu;
// `request_id: …`, `request_id='…'`, `"requestId": "…"` or a `request-id`
// header line. An error body can name another UUID (a file's, say) first.
const LABELLED = new RegExp(`request[_-]?id['"]?\\s*[:=]\\s*['"]?(${UUID.source})`, 'iu');
const INGESTED = /(?<![\w-])ingest:[^\s'"`,;)\]}]+/u;

/**
 * The request id in what was pasted: an imported one as it was recorded, else
 * the gateway's, lower-cased as it mints them: the one labelled as the
 * request's, else the first UUID. Null when there is none.
 */
export function requestIdIn(text: string): string | null {
  const imported = INGESTED.exec(text);
  if (imported !== null) return imported[0];
  const match = LABELLED.exec(text) ?? UUID.exec(text);
  return match === null ? null : (match[1] ?? match[0]).toLowerCase();
}

/** How a session's grouping reads: where the gateway took it from. */
export function sessionSourceLabel(source: string | undefined): string {
  switch (source) {
    case 'claude-code':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    case 'opencode':
      return 'OpenCode';
    case 'goose':
      return 'goose';
    case 'litellm':
      return 'LiteLLM header';
    case 'helicone':
      return 'Helicone header';
    case 'session-header':
      return 'Session ID header';
    case 'header':
      return 'Trajectory header';
    case 'otlp':
      return 'Sent over OTLP';
    default:
      return 'Several requests';
  }
}
