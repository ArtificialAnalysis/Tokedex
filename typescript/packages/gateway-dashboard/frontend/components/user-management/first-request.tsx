// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */

// The quick start's request step on Home: whether a request with the key it
// made was served, refused or failed, and what to do about a failure. The
// key's calls are read when the page opens, again when the window regains
// focus or the tab is shown, and every few seconds while the tab is visible,
// until one is served.
//
// The calls read is not passive, so each check counts as activity on the
// session. The checks therefore stop `FIRST_REQUEST_MAX_RECHECKS` after the
// person last looked at the page (opened it, came back to the window or tab,
// or asked to check again), and a page left open does not keep an idle
// session alive for long.

import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { callsRequest, parseCallList } from '../../../src/client.js';
import type { FixReader } from '../../../src/failure-guide.js';
import {
  FIRST_REQUEST_CALLS,
  FIRST_REQUEST_MAX_RECHECKS,
  FIRST_REQUEST_RECHECK_MS,
  firstRequestStatus,
  needsServedRead,
  readFailureEnds,
  settledFailures,
  type SeenFailures,
  type FirstRequestStatus,
} from '../../../src/first-request.js';
import type { AttributionDirectoryView, CallSummary } from '../../../src/observability-dto.js';
import { formatUtc, relativeTime, requestHref } from '../../../src/user-management/shared.js';
import { DocumentationLink } from '../documentation-link.js';
import { FixLinkContext, WhatToDo } from '../failure-help.js';
import { HttpError, useGateway } from '../gateway.js';
import { refusalFixKey } from '../refusals.js';
import type { AlertRecheckTargets } from './alerts-provider.js';

export interface LookWatcher {
  /** The person looked at the page: check now, and keep checking for another while. */
  look(): void;
  stop(): void;
}

/**
 * Calls `recheck` every `FIRST_REQUEST_RECHECK_MS` while the tab is visible,
 * never while it is hidden, and at once when the window regains focus or the
 * tab is shown again. After `FIRST_REQUEST_MAX_RECHECKS` checks with no look
 * in between it stops and calls `stopped`; a look starts it again. The
 * request step watches a key's calls with it, and the provider step the
 * gateway's credentials.
 */
export function watchWhileLooking(targets: AlertRecheckTargets, recheck: () => void, stopped: () => void): LookWatcher {
  let left = FIRST_REQUEST_MAX_RECHECKS;
  let timer: ReturnType<typeof setInterval> | undefined;
  const tick = (): void => {
    if (targets.document.visibilityState !== 'visible') return;
    left -= 1;
    recheck();
    if (left > 0) return;
    clearInterval(timer);
    timer = undefined;
    stopped();
  };
  const look = (): void => {
    left = FIRST_REQUEST_MAX_RECHECKS;
    timer ??= setInterval(tick, FIRST_REQUEST_RECHECK_MS);
    recheck();
  };
  const onVisibility = (): void => {
    if (targets.document.visibilityState === 'visible') look();
  };
  timer = setInterval(tick, FIRST_REQUEST_RECHECK_MS);
  targets.window.addEventListener('focus', look);
  targets.document.addEventListener('visibilitychange', onVisibility);
  return {
    look,
    stop() {
      clearInterval(timer);
      timer = undefined;
      targets.window.removeEventListener('focus', look);
      targets.document.removeEventListener('visibilitychange', onVisibility);
    },
  };
}

interface FirstRequestRead {
  readonly keyId: string | null;
  /** Null until a read lands, and once the reads cannot say. */
  readonly status: FirstRequestStatus | null;
  /** The reads cannot say, and are not made again (`readFailureEnds`). */
  readonly failed: boolean;
  readonly directory: AttributionDirectoryView | undefined;
}

export interface FirstRequestWatch extends FirstRequestRead {
  /** When the checks stopped for want of anyone looking; null while they run. */
  readonly stoppedAt: string | null;
  checkAgain(): void;
}

const UNREAD: FirstRequestRead = { keyId: null, status: null, failed: false, directory: undefined };

/**
 * The first request's status for `keyId`, checked until one is served;
 * nothing for a null key. `madeHere` is a key this page just made, under a
 * checklist already on screen.
 */
export function useFirstRequest(keyId: string | null, madeHere: boolean): FirstRequestWatch {
  const { request } = useGateway();
  const [read, setRead] = useState<FirstRequestRead>(UNREAD);
  const [checks, setChecks] = useState(0);
  const [stoppedAt, setStoppedAt] = useState<string | null>(null);
  // The key's failures this page has seen, and when (`settledFailures`).
  const seen = useRef<{ readonly keyId: string; readonly failures: SeenFailures } | null>(null);
  // A check still running when the next is due is left to finish, so a slow read still lands.
  const reading = useRef(false);
  const watcher = useRef<LookWatcher | null>(null);
  const current = read.keyId === keyId ? read : { ...UNREAD, keyId };

  useEffect(() => {
    if (keyId === null) return;
    const abort = new AbortController();
    reading.current = true;
    (async () => {
      const recent = parseCallList(await request(callsRequest({ keyId, limit: FIRST_REQUEST_CALLS }), abort.signal));
      const served = needsServedRead(recent.data) ? parseCallList(await request(callsRequest({ keyId, status: 'ok', limit: 1 }), abort.signal)).data[0] : undefined;
      return { recent, served };
    })().then(
      ({ recent, served }) => {
        if (abort.signal.aborted) return;
        reading.current = false;
        const history = seen.current?.keyId !== keyId;
        const settled = settledFailures(history ? new Map() : seen.current!.failures, recent.data, Date.now(), history && !madeHere);
        seen.current = { keyId, failures: settled.seen };
        const status = firstRequestStatus(recent.data, served, settled.failures);
        setRead({ keyId, status, failed: false, directory: recent.directory });
      },
      (error: unknown) => {
        if (abort.signal.aborted) return;
        reading.current = false;
        const status = error instanceof HttpError ? error.status : null;
        setRead((previous) => {
          const landed = previous.keyId === keyId && previous.status !== null;
          if (readFailureEnds(status, landed, madeHere)) return { ...UNREAD, keyId, failed: true };
          return previous.keyId === keyId ? previous : { ...UNREAD, keyId };
        });
      },
    );
    return () => {
      abort.abort();
      reading.current = false;
    };
  }, [keyId, madeHere, checks, request]);

  const watching = keyId !== null && !current.failed && current.status?.kind !== 'served';
  useEffect(() => {
    if (!watching) return;
    setStoppedAt(null);
    const watch = watchWhileLooking(
      { window, document },
      () => {
        setStoppedAt(null);
        if (!reading.current) setChecks((count) => count + 1);
      },
      () => setStoppedAt(new Date().toISOString()),
    );
    watcher.current = watch;
    return () => {
      watch.stop();
      watcher.current = null;
    };
  }, [watching, keyId]);

  const checkAgain = useCallback(() => watcher.current?.look(), []);
  return { ...current, stoppedAt: watching ? stoppedAt : null, checkAgain };
}

/** A checklist step: its label, what to do first (`before`), and beneath it what became of the key's requests. */
export function FirstRequestStep({ label, before, keyId, status, stoppedAt, directory, reader, canOpenRequests, now, onCheckAgain }: {
  label: ReactNode;
  before?: ReactNode;
  /** The key the step follows; null before there is one. */
  keyId: string | null;
  status: FirstRequestStatus | null;
  stoppedAt: string | null;
  directory: AttributionDirectoryView | undefined;
  reader: FixReader | null;
  /** Whether the reader may open Observability, which shows each reader its own requests. */
  canOpenRequests: boolean;
  now: number;
  onCheckAgain(): void;
}) {
  const served = status?.kind === 'served';
  return (
    <li className={served ? 'checklist-step done' : 'checklist-step'}>
      <span className="checklist-mark" aria-hidden="true">
        {served ? '✓' : ''}
      </span>
      <div className="checklist-body">
        <span>{label}</span>
        {before}
        <div className="checklist-body" aria-live="polite">
          {status !== null && <FirstRequestDetail status={status} keyId={keyId} directory={directory} reader={reader} canOpenRequests={canOpenRequests} now={now} />}
          {stoppedAt !== null && !served && (
            <span className="row">
              <span className="notice">Stopped checking at {formatUtc(stoppedAt)}.</span>
              <button type="button" className="btn btn-secondary" onClick={onCheckAgain}>
                Check again
              </button>
            </span>
          )}
        </div>
      </div>
    </li>
  );
}

function FirstRequestDetail({ status, keyId, directory, reader, canOpenRequests, now }: {
  status: FirstRequestStatus;
  keyId: string | null;
  directory: AttributionDirectoryView | undefined;
  reader: FixReader | null;
  canOpenRequests: boolean;
  now: number;
}) {
  const FixLink = useContext(FixLinkContext);
  switch (status.kind) {
    case 'waiting':
      return (
        <p className="notice">
          Waiting for a request to a model with this key. Test key and listing models do not count. If your client shows an error and nothing appears here, check that it uses this key and this gateway&apos;s address.
        </p>
      );
    case 'cancelled':
      return <p className="notice">The latest request stopped before it finished: the client disconnected, or it ran out of time. Waiting for one to be served.</p>;
    case 'served': {
      const at = status.call.endedAt ?? status.call.startedAt;
      const link = detailLink(status.call, keyId, canOpenRequests, reader, false);
      return (
        <>
          <p className="notice">
            Served a request <span title={formatUtc(at)}>{relativeTime(at, now)}</span>.
          </p>
          {link !== null && <FixLink className="doc-link" href={link.href} label={link.label} />}
        </>
      );
    }
    case 'refused':
    case 'failed': {
      const reason = status.reason;
      const headline =
        status.kind === 'refused'
          ? `The latest request was refused${reason === null ? '' : `: ${reason}`}.`
          : status.call.error?.httpStatus == null
            ? `The latest request failed before the provider answered${reason === null ? '' : ` (${reason})`}.`
            : `The latest request failed at the provider: ${reason}.`;
      // What to do may already open the key, which lists its calls.
      const offersKey = status.guide?.fixes.some((fix) => fix === 'key' || fix === 'keys') ?? false;
      const link = detailLink(status.call, keyId, canOpenRequests, reader, offersKey);
      return (
        <>
          <p className="notice">{headline}</p>
          {status.others.length > 0 && <p className="notice">Other recent requests: {status.others.join(', ')}.</p>}
          {status.guide !== null ? (
            <WhatToDo guide={status.guide} reader={reader} fixKey={status.kind === 'refused' ? refusalFixKey(status.call, directory, false) : null} />
          ) : (
            <span className="row">
              <DocumentationLink slug="errors-and-limits">Errors guide</DocumentationLink>
            </span>
          )}
          {link !== null && <FixLink className="doc-link" href={link.href} label={link.label} />}
        </>
      );
    }
  }
}

/**
 * Where the request itself is shown: Observability, found by its request id,
 * to a reader who may open it; otherwise the key's own window, whose usage
 * lists its calls, unless What to do already opens it.
 */
function detailLink(call: Pick<CallSummary, 'id' | 'workspaceId'>, keyId: string | null, canOpenRequests: boolean, reader: FixReader | null, offersKey: boolean): { href: string; label: string } | null {
  if (canOpenRequests) return { href: requestHref(call.id, call.workspaceId), label: 'Open it in Observability' };
  if (keyId === null || offersKey || reader === null || !reader.can('inference_keys.read')) return null;
  return { href: `/api-keys/?key=${encodeURIComponent(keyId)}`, label: 'Open the key' };
}
