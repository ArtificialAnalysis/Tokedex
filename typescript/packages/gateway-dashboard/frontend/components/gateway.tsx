// What every page asks the shell for: the signed-in session and the two ways
// to reach the gateway with it. Kept apart from the shell so the pages and
// the user-management kit can import it without importing the shell.

import { createContext, useContext } from 'react';
import type * as client from '../../src/client.js';
import { controlErrorText, parseReply } from '../../src/user-management/shared.js';
import type { AuthConfigView, PrincipalSummary, SessionEstablished } from '../../src/user-management/shared-dto.js';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The gateway's error code, when its envelope carried one. */
    readonly code: string | null = null,
    /** The envelope's other fields (`ApiErrorView.extra`), when it carried any. */
    readonly extra: Readonly<Record<string, unknown>> = {},
    /** The request field the refusal is about, when the envelope named one, so a form can show it under that field. */
    readonly param: string | null = null,
  ) {
    super(message);
  }
}

/** A refused control-plane reply, from its status and body: `controlErrorText`'s words, and the envelope's code and other fields. */
export function controlRefusal(status: number, text: string): HttpError {
  const { json, error } = parseReply(text);
  return new HttpError(status, controlErrorText(status, json), error.code, error.extra, error.param);
}

/** A refusal the gateway gives until the person confirms it is them (a step-up). */
export function needsStepUp(error: unknown): boolean {
  return error instanceof HttpError && error.status === 403 && error.code === 'reauthentication_required';
}

/** The signed-in session with user management on: a cookie, its CSRF token, and who it is. */
export interface UserManagementSession {
  readonly config: AuthConfigView;
  readonly principal: PrincipalSummary;
  /** The live session's CSRF token, for the sign-in plane's own calls. */
  csrfToken(): string;
  /** Replace the CSRF token (and principal) after a step-up or a password change re-issued the session. */
  adopt(established: SessionEstablished): void;
  signOut(): void;
  /** The master key chose to create the first account: show its form in place of the dashboard. */
  createAccount(): void;
  /** Read `GET /auth/v1/config` again, after a change to what it reports (the password minimum). */
  rediscover(): void;
}

export interface GatewayContext {
  /** Non-empty while signed in: the bearer with user management off, an opaque marker for a cookie session. */
  sessionKey: string;
  authSignal: AbortSignal;
  ready: boolean;
  send: (spec: client.RequestSpec, signal?: AbortSignal) => Promise<Response>;
  request: (spec: client.RequestSpec, signal?: AbortSignal) => Promise<unknown>;
  /**
   * A model call with a key the page holds (a playground key). It rides the
   * session's lifetime but never its credential, and a refusal of that key
   * never reads as the session expiring.
   */
  sendInference: (spec: client.RequestSpec, token: string, signal?: AbortSignal) => Promise<Response>;
  /** Null with user management off. */
  userManagement: UserManagementSession | null;
}

export const Gateway = createContext<GatewayContext | null>(null);

export function useGateway(): GatewayContext {
  const context = useContext(Gateway);
  if (!context) throw new Error('Missing dashboard shell');
  return context;
}
