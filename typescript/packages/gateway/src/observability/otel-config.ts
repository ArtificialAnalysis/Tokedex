const CONSOLE_OTLP_INGEST_TOKEN_ENV = 'TOKEDEX_CONSOLE_OTLP_INGEST_TOKEN';
export const CONSOLE_OTLP_INGEST_TOKEN_HEADER = 'x-tokedex-console-otlp-ingest-token';

export function normalizeOtlpTraceEndpoint(endpoint: string): string {
  const trimmed = endpoint.replace(/\/+$/, '');
  if (trimmed.endsWith('/v1/traces')) return trimmed;
  if (trimmed.endsWith('/v1')) return `${trimmed}/traces`;
  return `${trimmed}/v1/traces`;
}

export function consoleOtlpEndpointFromBase(base: string | undefined): string | undefined {
  if (base === undefined || base === '') return undefined;
  const trimmed = base.replace(/\/+$/, '');
  if (trimmed.endsWith('/api/otel/v1/traces')) return `${trimmed.slice(0, -'/api/otel/v1/traces'.length)}/v1/traces`;
  if (trimmed.endsWith('/v1/traces')) return trimmed;
  if (trimmed.endsWith('/api/otel')) return `${trimmed.slice(0, -'/api/otel'.length)}/v1/traces`;
  return `${trimmed}/v1/traces`;
}

export function consoleOtelIngestHeadersFromEnv(env: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string>> {
  const token = env[CONSOLE_OTLP_INGEST_TOKEN_ENV]?.trim();
  return token === undefined || token === '' ? {} : { [CONSOLE_OTLP_INGEST_TOKEN_HEADER]: token };
}

export function parseOtelHeaders(value: string | undefined): Readonly<Record<string, string>> {
  if (value === undefined || value.trim() === '') return {};
  const headers: Record<string, string> = {};
  for (const rawPair of value.split(',')) {
    const pair = rawPair.trim();
    if (pair === '') continue;
    const separator = pair.indexOf('=');
    if (separator <= 0) continue;
    const key = decodeURIComponent(pair.slice(0, separator).trim());
    const headerValue = decodeURIComponent(pair.slice(separator + 1).trim());
    if (key !== '' && headerValue !== '') headers[key] = headerValue;
  }
  return headers;
}
