// The `/control/v1/*` control-event read API (OBS1 read surface). Mounted UNDER
// the control-plane app at `/v1`, so the gate the standalone root registers on
// the control prefix covers it (the master key alone with user management off:
// a virtual key is rejected) and it registers none of its own, giving
// `/control/v1/events`, `/control/v1/events/:id`, `/control/v1/events/stream`,
// and `/control/v1/status`.
//
// STRICTLY read-only: every route reads the journal (in bounded slices, see
// `queries.ts`) or the coordinator's status snapshot and NEVER appends — so
// serving the stream can't recurse into new `control.read.*` events. It is a
// SEPARATE plane from `/observability/v1` (inference traces) and from the
// unversioned `/control/*` CRUD routes; it never mutates config or serves
// inference.

import { Hono, type Context } from 'hono';
import type { ControlEventFilters } from '@tokedex/gateway-dashboard/control-events';
import { GatewayError } from '@tokedex/engine';
import type { MutationCoordinator } from '../mutation-coordinator.js';
import type { AuditJournal } from '@tokedex/ports';
import { filterFingerprint } from '../../observability/read-api/cursor.js';
import { parseLimit } from '../../observability/read-api/limits.js';
import { contentStatus, errorResponse } from '../../http-errors.js';
import { CursorExpiredError, decodeCursor, encodeCursor } from './cursor.js';
import { earliestSequence, getControlEvent, latestSequence, listControlEvents, type ControlEventQueryFilters } from './queries.js';

export interface ControlEventsStreamOptions {
  readonly shutdown?: AbortSignal;
  // Poll cadence for the SSE follow loop (ms). The journal has no event bus, so
  // the follower polls for sequences past the last one it sent.
  readonly pollMs?: number;
  // Heartbeat comment cadence (ms) so idle connections and proxies stay open.
  readonly heartbeatMs?: number;
  // How many trailing events to backfill when a subscriber connects with no
  // resume cursor (bounded so a fresh follow never dumps the whole journal).
  readonly backfillWindow?: number;
  // Disconnect a slow subscriber once this many frames are buffered unread —
  // the stream is bounded, not retained indefinitely.
  readonly maxBufferedFrames?: number;
  // The most events one poll sends; a backlog drains over the next polls.
  readonly maxFramesPerPoll?: number;
  // How often a gated stream re-checks that its caller may still read it (ms).
  readonly revalidateMs?: number;
}

export interface ControlEventsDeps {
  // The audited coordinator — source of the journal (for reads) and the pinned
  // ControlStatus snapshot. `journal` is undefined in `off` mode.
  readonly coordinator: MutationCoordinator;
  readonly now?: () => Date;
  readonly stream?: ControlEventsStreamOptions;
  /**
   * With user management's gate, whether the request that opened a stream
   * would still be allowed now. A stream outlives its request, so without
   * this a revoked session or key, or a principal that lost `audit.read`,
   * would keep reading the whole journal until the client hung up.
   */
  readonly stillAuthorized?: (c: Context) => Promise<boolean>;
}

// The SSE stream uses the empty filter set, so its cursor fingerprint is fixed
// and a `Last-Event-ID` minted by the stream validates against it.
const STREAM_FILTER_HASH = filterFingerprint(JSON.stringify(['', '', '', '', '', '', '', '', '', '']));

export function createControlEventsApp(deps: ControlEventsDeps): Hono {
  const app = new Hono();
  const now = deps.now ?? (() => new Date());

  app.onError((err, c) => {
    if (err instanceof CursorExpiredError) {
      return c.json(
        { error: { message: err.message, type: 'invalid_request_error', code: 'CursorExpired' }, earliest: err.earliest },
        410
      );
    }
    const { status: code, body } = errorResponse(err);
    return c.json(body, contentStatus(code));
  });

  app.get('/status', (c) => c.json(deps.coordinator.controlStatus()));

  app.get('/events', async (c) => {
    const journal = deps.coordinator.journal;
    // `off` mode has no journal: an empty, well-formed list (the UI still renders,
    // and the status endpoint explains why it's empty).
    if (journal === undefined) {
      return c.json({ object: 'list', data: [], page: { next: null, hasMore: false, limit: parseLimit(c.req.query('limit')), earliest: null } });
    }
    const filters = filtersFromQuery(c.req.query.bind(c.req));
    const cursor = c.req.query('cursor');
    const limit = parseLimit(c.req.query('limit'));
    return c.json(await listControlEvents(journal, { filters, cursor, limit }));
  });

  // Registered BEFORE `/events/:eventId` so the literal `stream` path isn't
  // captured by the `:eventId` param route.
  app.get('/events/stream', async (c) => {
    const journal = deps.coordinator.journal;
    if (journal === undefined) throw new GatewayError('ServiceUnavailable', 'control-event journal is disabled (mode: off)');
    const stillAuthorized = deps.stillAuthorized;
    return streamEvents(journal, c.req.header('Last-Event-ID') ?? c.req.query('cursor'), deps.stream ?? {}, now, stillAuthorized === undefined ? undefined : () => stillAuthorized(c));
  });

  app.get('/events/:eventId', async (c) => {
    const journal = deps.coordinator.journal;
    const eventId = c.req.param('eventId');
    const event = journal !== undefined ? await getControlEvent(journal, eventId) : undefined;
    if (event === undefined) throw new GatewayError('NotFound', `no control event with id "${eventId}"`);
    return c.json(event);
  });

  return app;
}

// --- SSE backfill-then-follow -----------------------------------------------

async function streamEvents(
  journal: AuditJournal,
  resumeToken: string | undefined,
  options: ControlEventsStreamOptions,
  now: () => Date,
  stillAuthorized?: () => Promise<boolean>
): Promise<Response> {
  const pollMs = options.pollMs ?? 1000;
  const revalidateMs = options.revalidateMs ?? 60_000;
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const backfillWindow = options.backfillWindow ?? 50;
  const maxBufferedFrames = options.maxBufferedFrames ?? 1000;
  const maxFramesPerPoll = options.maxFramesPerPoll ?? 500;
  const encoder = new TextEncoder();

  // Resolve the resume position. A pruned/foreign resume cursor is a gap → 410
  // BEFORE the stream opens, so the client restarts without Last-Event-ID.
  let afterSeq: number;
  if (resumeToken !== undefined && resumeToken !== '') {
    const pos = decodeCursor(resumeToken, STREAM_FILTER_HASH);
    const earliestSeq = await earliestSequence(journal);
    if (pos.journalId !== journal.journalId || (earliestSeq !== null && pos.sequence < earliestSeq)) {
      throw new CursorExpiredError(
        earliestSeq !== null ? encodeCursor({ journalId: journal.journalId, sequence: earliestSeq }, STREAM_FILTER_HASH) : null
      );
    }
    afterSeq = pos.sequence;
  } else {
    // Fresh follow: bounded trailing backfill, then live tail.
    afterSeq = Math.max(0, (await latestSequence(journal)) - backfillWindow);
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  let finish: () => void;
  let lastFrameAt = now().getTime();
  let authorizedAt = now().getTime();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      finish = () => {
        if (timer === undefined) return;
        stop();
        controller.close();
      };
      const push = (frame: string): void => {
        controller.enqueue(encoder.encode(frame));
        lastFrameAt = now().getTime();
      };
      let pumping = false;
      const pump = async (): Promise<void> => {
        if (pumping) return;
        pumping = true;
        try {
          // Disconnect a slow subscriber rather than buffering unboundedly.
          if (controller.desiredSize !== null && controller.desiredSize < -maxBufferedFrames) {
            return finish();
          }
          // End the stream once its caller may no longer read it; a check
          // that cannot be answered ends it too.
          if (stillAuthorized !== undefined && now().getTime() - authorizedAt >= revalidateMs) {
            authorizedAt = now().getTime();
            if (!(await stillAuthorized().catch(() => false))) {
              return finish();
            }
          }
          if (timer === undefined) return;
          let sent = false;
          for (const entry of await journal.readSince(afterSeq, maxFramesPerPoll)) {
            if (timer === undefined) return;
            const id = encodeCursor({ journalId: journal.journalId, sequence: entry.sequence }, STREAM_FILTER_HASH);
            push(`id: ${id}\ndata: ${JSON.stringify(entry.record)}\n\n`);
            afterSeq = entry.sequence;
            sent = true;
          }
          if (timer !== undefined && !sent && now().getTime() - lastFrameAt >= heartbeatMs) push(`: heartbeat\n\n`);
        } catch {
          // A backend read failure ends the stream; the client reconnects with
          // its Last-Event-ID and resumes from the journal.
          finish();
        } finally {
          pumping = false;
        }
      };
      timer = setInterval(() => void pump(), pollMs);
      timer.unref?.();
      // Shutdown can race the asynchronous cursor lookup above.
      if (options.shutdown?.aborted) return finish();
      options.shutdown?.addEventListener('abort', finish, { once: true });
      void pump(); // immediate backfill
    },
    cancel() {
      stop();
    },
  });

  function stop(): void {
    options.shutdown?.removeEventListener('abort', finish);
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  }

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  });
}

// --- helpers ----------------------------------------------------------------

function filtersFromQuery(query: (name: string) => string | undefined): ControlEventQueryFilters {
  const pick = (name: keyof ControlEventFilters): string | undefined => {
    const v = query(name);
    return v === undefined || v === '' ? undefined : v;
  };
  const filters: Record<string, string> = {};
  for (const name of ['since', 'until', 'category', 'eventType', 'action', 'outcome', 'resourceType', 'resourceId', 'operationId', 'workspaceId'] as const) {
    const value = pick(name);
    if (value !== undefined) filters[name] = value;
  }
  // Unknown query params are simply not read (additive-friendly); enum-valued
  // filters are compared as strings against the record, so no cast is needed.
  return filters as ControlEventQueryFilters;
}
