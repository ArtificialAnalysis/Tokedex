import { createContext, createElement, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { RequestSpec } from '../../../src/client.js';
import { passiveRead } from '../../../src/client-kit.js';
import { capabilityReadKey, capabilityValue, loadedReadKey, recheckRequest } from '../../../src/user-management/shared.js';
import { HttpError, useGateway, type GatewayContext } from '../gateway.js';
import type { ServerPaging } from './data-table.js';
import { useUserManagement } from './features.js';
import { runChange } from './step-up.js';

const ReadScope = createContext<(() => () => void) | null>(null);

/** Only descendant useLoaded reads keep this region busy, until their parsed result renders. */
export function ReadBoundary({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState(0);
  const begin = useCallback(() => {
    setPending((count) => count + 1);
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      setPending((count) => count - 1);
    };
  }, []);
  return createElement(ReadScope.Provider, { value: begin }, createElement('div', { className: 'stack', 'aria-busy': pending > 0 }, children));
}

export interface Action {
  readonly pending: boolean;
  readonly error: string;
  /** The request field the last refusal named (`param`), so a form shows it under that field; null for any other failure. */
  readonly errorParam: string | null;
  setError(message: string): void;
  /** Run one change (with a step-up when the gateway asks for one); true when it went through. */
  run(change: () => Promise<unknown>): Promise<boolean>;
}

/** One change at a time, its pending state and its error, for a button or a form. */
export function useAction(): Action {
  const um = useUserManagement();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [errorParam, setErrorParam] = useState<string | null>(null);
  const busy = useRef(false);
  const run = useCallback(
    async (change: () => Promise<unknown>) => {
      if (busy.current) return false;
      busy.current = true;
      setPending(true);
      setError('');
      setErrorParam(null);
      try {
        await runChange(um, change);
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        setErrorParam(e instanceof HttpError ? e.param : null);
        return false;
      } finally {
        busy.current = false;
        setPending(false);
      }
    },
    [um],
  );
  const setOwnError = useCallback((message: string) => {
    setError(message);
    setErrorParam(null);
  }, []);
  return { pending, error, errorParam, setError: setOwnError, run };
}

export interface Loaded<T> {
  readonly value: T | null;
  /** The key `value` was read under: an earlier one's while the read for a new key is under way. */
  readonly valueKey: string | null;
  readonly error: string;
  /** Whether the latest read that completed failed: from that failure until a read succeeds, a retry under way included, while `error` is cleared. */
  readonly failed: boolean;
  readonly loading: boolean;
  reload(): void;
}

/** Capture each read's completion, then release its boundary only after that result commits. */
function useReadBoundary(readKey: string | null, revision: number, request: GatewayContext['request'], automaticRevision: number | undefined) {
  const beginRead = useContext(ReadScope);
  const finishRead = useRef<(() => void) | null>(null);
  const [renderedRead, setRenderedRead] = useState<(() => void) | null>(null);
  // Register before paint, not when the passive effect happens to send the request.
  useLayoutEffect(() => {
    const finish = readKey === null ? null : beginRead?.() ?? null;
    finishRead.current = finish;
    return () => finish?.();
  }, [beginRead, request, readKey, revision, automaticRevision]);
  // A reply alone is not ready: its parsed value or error must have committed to the DOM.
  useLayoutEffect(() => { renderedRead?.(); }, [renderedRead]);
  // Changing scope must also re-run the caller's read, even under the same request key.
  return useCallback(() => {
    const finish = finishRead.current;
    return () => setRenderedRead(() => finish);
  }, [beginRead]);
}

/**
 * One control-plane read, parsed, re-read when `key` changes, when `spec`
 * turns from null to a request (`loadedReadKey`), or on `reload()`. A
 * superseded read never lands, but `value` stays the last read that did, after
 * a failure too: `valueKey` says which. With `rechecks`, `key` is a
 * `recheckReadKey`, and a read whose check alone moved on is sent as the
 * page's own repeat (`recheckRequest`), never counted as the reader's
 * activity. If `automaticRevision` changes, the repeat is passive even if the
 * URL moves with it, such as a report that follows the current month.
 */
export function useLoaded<T>(spec: RequestSpec | null, parse: (json: unknown) => T, key: string = spec?.url ?? '', options: { readonly rechecks?: boolean; readonly automaticRevision?: number } = {}): Loaded<T> {
  const { request } = useGateway();
  const [read, setRead] = useState<{ readonly value: T; readonly key: string } | null>(null);
  const [error, setError] = useState('');
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((current) => current + 1), []);
  const readKey = loadedReadKey(spec, key);
  const attempted = useRef<{ readonly key: string; readonly automaticRevision: number | undefined } | null>(null);
  const automaticRevision = options.automaticRevision;
  const captureSettlement = useReadBoundary(readKey, revision, request, automaticRevision);
  useEffect(() => {
    if (spec === null) {
      // Nothing is read now: an earlier read's error is not shown with a Retry
      // that would send nothing, nor its abandoned wait as loading.
      setError('');
      setLoading(false);
      return;
    }
    const rendered = captureSettlement();
    const previous = attempted.current;
    const sent = previous !== null && previous.automaticRevision !== automaticRevision
      ? passiveRead(spec)
      : options.rechecks === true ? recheckRequest(spec, key, previous?.key ?? null) : spec;
    attempted.current = { key, automaticRevision };
    const abort = new AbortController();
    setLoading(true);
    setError('');
    request(sent, abort.signal).then((json) => {
      if (abort.signal.aborted) return;
      setRead({ value: parse(json), key });
      setFailed(false);
      setLoading(false);
      rendered();
    }).catch(
      (e: unknown) => {
        if (abort.signal.aborted) return;
        setError(e instanceof Error ? e.message : String(e));
        setFailed(true);
        setLoading(false);
        rendered();
      },
    );
    return () => abort.abort();
  }, [captureSettlement, request, readKey, revision, automaticRevision]);
  return { value: read === null ? null : read.value, valueKey: read === null ? null : read.key, error, failed, loading, reload };
}

type PageRead<T> = Pick<Loaded<T>, 'value' | 'valueKey' | 'error'>;

export interface Pages {
  readonly cursor: string | undefined;
  /** Pass as `useLoaded`'s key: `listed` shows only what was read under it. */
  readonly key: string;
  /** The page to show, or null while only other filters' rows were read. */
  listed<T>(read: PageRead<T>): T | null;
  paging(read: PageRead<{ readonly next: string | null }>): ServerPaging;
}

/** New filters start on the first page in the same render: reset in an effect, they are first requested with the old page's cursor. */
export function usePages(filterKey: string): Pages {
  const [opened, setOpened] = useState<{ readonly filterKey: string; readonly cursors: readonly (string | undefined)[] }>({ filterKey, cursors: [undefined] });
  const current = opened.filterKey === filterKey ? opened : { filterKey, cursors: [undefined] };
  if (current !== opened) setOpened(current);
  const { cursors } = current;
  const cursor = cursors.at(-1);
  const prefix = `${JSON.stringify(filterKey)}\n`;
  const key = `${prefix}${JSON.stringify(cursor ?? null)}`;
  const listed = <T>(read: PageRead<T>): T | null => (read.valueKey?.startsWith(prefix) ? read.value : null);
  return {
    cursor,
    key,
    listed,
    paging: (read) => {
      const next = listed(read)?.next ?? null;
      const landed = read.valueKey === key;
      // Next stays enabled while the next page is read, so it keeps the keyboard focus.
      return {
        hasNext: next !== null && (landed || read.error === ''),
        hasPrevious: cursors.length > 1,
        onNext: () => landed && next !== null && setOpened({ filterKey, cursors: [...cursors, next] }),
        onPrevious: () => setOpened({ filterKey, cursors: cursors.slice(0, -1) }),
      };
    },
  };
}

/**
 * A read whose reply says what the reader may do (a workspace's `access`, a
 * person's `manageable`): read again when the reader's grants change, as
 * `/me` reads them when the page is focused, and its value withheld until a
 * read under the current grants lands, and from a failed read until one
 * succeeds, a Retry under way included (`capabilityValue`), so no control is
 * offered from what the reader could do before.
 */
export function useCapabilityRead<T>(spec: RequestSpec | null, parse: (json: unknown) => T): Loaded<T> {
  const um = useUserManagement();
  const key = capabilityReadKey(spec?.url ?? '', um?.grants ?? '');
  const loaded = useLoaded(spec, parse, key);
  return { ...loaded, value: capabilityValue(loaded, key) };
}
