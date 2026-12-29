import type { DialectBinding } from '@tokedex/engine';
import type { ObservabilityBase } from '../../observability/request-context.js';
import { createHash } from 'node:crypto';
import type { GatewayLogger, RequestLogEntry, RequestLogError } from '../../logging/logger.js';
import { type CompiledPublicError, compiledUpstreamErrorBody, compiledErrorCause } from '../errors.js';

export function observabilityEndpoint(binding: DialectBinding): ObservabilityBase['endpoint'] {
  if (binding.clientDialectId === 'openai.chat-completions') return 'chat_completions';
  if (binding.clientDialectId === 'openai.responses') return 'responses';
  if (binding.clientDialectId === 'anthropic.messages') return 'messages';
  return 'direct';
}

/**
 * What ModelGroup admission reads of a request, hashed: its method, path,
 * the fidelity policy its header named and the body bytes parsed, each part
 * ended by a newline. The endpoint harness's proxy hashes the same parts.
 */
export function admissionRequestDigest(method: string, path: string, policy: string | undefined, body: Uint8Array): string {
  return createHash('sha256').update(`${method}\n${path}\n${policy ?? ''}\n`).update(body).digest('hex');
}

export function safeLog(logger: GatewayLogger, entry: RequestLogEntry): void {
  try { logger(entry); } catch { /* logging never changes gateway execution */ }
}

export function compiledRouteLabel(binding: DialectBinding): string {
  // A route template can contain a caller-selected native model segment, so
  // structured logs use only the installed binding identity, never req.path.
  return `compiled:${binding.clientDialectId}`;
}

export function compiledLogError(error: CompiledPublicError, cause?: unknown): RequestLogError {
  const upstream = compiledUpstreamErrorBody(cause);
  return {
    kind: 'CompiledGateway',
    subkind: String(error.status),
    code: error.code,
    message: error.message,
    ...(upstream === undefined ? {} : { upstream }),
    ...(error.status === 500 && cause !== undefined ? compiledErrorCause(cause) : {}),
  };
}

export const cancelledLogError: RequestLogError = Object.freeze({
  kind: 'Network',
  subkind: 'Abort',
  code: 'client_cancelled',
  message: 'client cancelled request',
});
