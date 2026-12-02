// Synthetic, offline Amazon Bedrock Messages bodies. Nothing here was recorded
// from a live service: the origins, region token, keys, model id and
// signatures are invented, and the shapes follow the public Anthropic
// Messages wire that Bedrock's Anthropic route documents.

export const BEDROCK_FIXTURE_MODEL = 'fixture-bedrock-model';
export const BEDROCK_FIXTURE_ORIGIN = 'https://bedrock-runtime.fixture-region-1.amazonaws.com/anthropic';
export const BEDROCK_FIXTURE_NEIGHBOR_ORIGIN = 'https://bedrock-runtime.fixture-region-2.amazonaws.com/anthropic';
export const BEDROCK_FIXTURE_KEY = 'synthetic-alpha-key-not-a-credential';
export const BEDROCK_FIXTURE_NEIGHBOR_KEY = 'synthetic-bravo-key-not-a-credential';

/** Opaque signature bytes that a lossy re-encode (trim, unescape, base64 normalize) would change. */
export const BEDROCK_FIXTURE_SIGNATURE = 'synthetic-signature/not+a+secret==\\u00e9 "quoted"';
export const BEDROCK_FIXTURE_TOOL_CALL_ID = 'toolu_fixture_bedrock_01';

export const BEDROCK_FIXTURE_USAGE = {
  input_tokens: 12,
  output_tokens: 23,
  cache_creation_input_tokens: 5,
  cache_read_input_tokens: 7,
} as const;

/** A buffered reply: signed thinking with empty text, then text, then a tool call. */
export function bedrockMessage(signature: string = BEDROCK_FIXTURE_SIGNATURE) {
  return {
    id: 'msg_fixture_bedrock_buffered',
    type: 'message',
    role: 'assistant',
    model: BEDROCK_FIXTURE_MODEL,
    content: [
      { type: 'thinking', thinking: '', signature },
      { type: 'text', text: 'Checking the forecast.' },
      { type: 'tool_use', id: BEDROCK_FIXTURE_TOOL_CALL_ID, name: 'lookup_weather', input: { city: 'Tromsø', days: 2 } },
    ],
    stop_reason: 'tool_use',
    stop_sequence: null,
    usage: BEDROCK_FIXTURE_USAGE,
  };
}

/** The same turn as SSE events; the signature arrives as a `signature_delta` before the block stops. */
export function bedrockStreamEvents(signature: string = BEDROCK_FIXTURE_SIGNATURE): readonly Record<string, unknown>[] {
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_fixture_bedrock_streamed', type: 'message', role: 'assistant', model: BEDROCK_FIXTURE_MODEL,
        content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 1, cache_creation_input_tokens: 5, cache_read_input_tokens: 7 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Checking the ' } },
    { type: 'ping' },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'forecast.' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: BEDROCK_FIXTURE_TOOL_CALL_ID, name: 'lookup_weather', input: {} } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"city":"Trom' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: 'sø","days":2}' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 23 } },
    { type: 'message_stop' },
  ];
}

/** Standard named SSE records, one per event. */
export function sseText(events: readonly Record<string, unknown>[]): string {
  return events.map((event) => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

/** Anthropic's own error envelope, which Bedrock's Anthropic route may pass through. */
export function anthropicErrorEnvelope(type: string, message: string): string {
  return JSON.stringify({ type: 'error', error: { type, message } });
}

/** The assumed plain AWS JSON error body: a bare `message`, with the category only in `x-amzn-ErrorType`. */
export function awsErrorEnvelope(message: string): string {
  return JSON.stringify({ message });
}

/**
 * Untyped AWS errors, with the subkind the HTTP status alone implies under
 * the client's current rule for bodies without an Anthropic `error.type`; a
 * reviewed host fact may later refine it. The 400 prose reads like a context
 * overflow on purpose.
 */
export const AWS_STATUS_ERRORS = [
  { status: 400, amznErrorType: 'ValidationException', message: 'max_tokens exceeds the model context window', subkind: 'BadRequest' },
  { status: 401, amznErrorType: 'UnrecognizedClientException', message: 'The security token included in the request is invalid', subkind: 'Authentication' },
  { status: 403, amznErrorType: 'AccessDeniedException', message: 'You do not have access to the model with the specified model ID', subkind: 'PermissionDenied' },
  { status: 429, amznErrorType: 'ThrottlingException', message: 'Too many requests, please wait before trying again', subkind: 'RateLimit' },
  { status: 500, amznErrorType: 'InternalServerException', message: 'The server encountered an internal error', subkind: 'ServerError' },
  { status: 503, amznErrorType: 'ServiceUnavailableException', message: 'Service is temporarily unavailable', subkind: 'ServiceUnavailable' },
] as const;
