export interface DashboardSession {
  readonly key: string;
  readonly controller: AbortController;
}

export interface ValidationAttempt {
  readonly key: string;
  readonly controller: AbortController;
}

export type ValidationDecision =
  | 'accepted'
  | 'rejected'
  | 'connection'
  | 'obsolete';

export type ResponseDecision = 'continue' | 'rejected' | 'obsolete';

export interface SessionGuard {
  beginValidation(key: string): ValidationAttempt;
  cancelValidation(): void;
  /**
   * Make `key` the live session now, without a validation round trip: a
   * cookie sign-in has already been answered by the gateway, and its session
   * is what the reply set. Ends the previous session and any validation.
   */
  adopt(key: string): DashboardSession;
  clear(): DashboardSession;
  current(): DashboardSession;
  isCurrent(session: DashboardSession): boolean;
  signalFor(session: DashboardSession, caller?: AbortSignal): AbortSignal;
  completeValidation(
    attempt: ValidationAttempt,
    status?: number,
  ): ValidationDecision;
  completeResponse(
    session: DashboardSession,
    status: number,
    signal?: AbortSignal,
  ): ResponseDecision;
  completeBody(session: DashboardSession, caller?: AbortSignal): boolean;
}

function session(key = ''): DashboardSession {
  return { key, controller: new AbortController() };
}

function validation(key: string): ValidationAttempt {
  return { key, controller: new AbortController() };
}

/**
 * Synchronous ownership for the dashboard's browser-only master-key session.
 * React and storage render the decisions this guard makes; neither is used to
 * determine whether an asynchronous completion still owns the live session.
 */
export function createSessionGuard(): SessionGuard {
  let active = session();
  let pending: ValidationAttempt | undefined;

  function replace(key = ''): DashboardSession {
    active.controller.abort();
    active = session(key);
    return active;
  }

  function isCurrent(candidate: DashboardSession): boolean {
    return active === candidate && !candidate.controller.signal.aborted;
  }

  return {
    beginValidation(key) {
      pending?.controller.abort();
      const attempt = validation(key);
      pending = attempt;
      return attempt;
    },
    cancelValidation() {
      pending?.controller.abort();
      pending = undefined;
    },
    adopt(key) {
      pending?.controller.abort();
      pending = undefined;
      return replace(key);
    },
    clear() {
      pending?.controller.abort();
      pending = undefined;
      return replace();
    },
    current() {
      return active;
    },
    isCurrent,
    signalFor(candidate, caller) {
      return caller
        ? AbortSignal.any([candidate.controller.signal, caller])
        : candidate.controller.signal;
    },
    completeValidation(attempt, status) {
      if (pending !== attempt || attempt.controller.signal.aborted)
        return 'obsolete';
      pending = undefined;
      if (status !== undefined && status >= 200 && status < 300) {
        replace(attempt.key);
        return 'accepted';
      }
      if (status === 401) return 'rejected';
      return 'connection';
    },
    completeResponse(candidate, status, signal) {
      if (!isCurrent(candidate) || signal?.aborted) return 'obsolete';
      if (status === 401) return 'rejected';
      return 'continue';
    },
    completeBody(candidate, caller) {
      return isCurrent(candidate) && !caller?.aborted;
    },
  };
}
