import { isGatewayError } from '@tokedex/engine';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { describeError } from './access/contract/http.js';

interface ErrorBody {
  readonly error: { readonly message: string; readonly type: string; readonly code: string };
}

export const INTERNAL_ERROR_MESSAGE = 'the gateway could not complete this request; its log has the detail';

/**
 * A fault says nothing about itself: a store's or a driver's message can name
 * its file or its database, so the detail goes to the operator log, never the
 * reply.
 */
export function internalErrorResponse(err: unknown, warn: (message: string) => void): { status: number; body: ErrorBody } {
  warn(`[tokedex] a control request failed: ${describeError(err)}`);
  return { status: 500, body: { error: { message: INTERNAL_ERROR_MESSAGE, type: 'server_error', code: 'Internal' } } };
}

/** The common read-API error envelope, after a router handles its specialized errors. */
export function errorResponse(err: unknown, warn: (message: string) => void = (message) => console.warn(message)): { status: number; body: ErrorBody } {
  if (isGatewayError(err)) {
    return { status: err.status, body: { error: { message: err.message, type: err.openAiType, code: err.code } } };
  }
  return internalErrorResponse(err, warn);
}

export function contentStatus(code: number): ContentfulStatusCode {
  return Number.isInteger(code) && code >= 100 && code <= 599 ? (code as ContentfulStatusCode) : 500;
}
