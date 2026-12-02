// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { describe, it, test, vi } from 'vitest';
import type { TestContext } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseCallList } from '../../../src/client.js';
import type { FixReader } from '../../../src/failure-guide.js';
import { FIRST_REQUEST_MAX_RECHECKS, FIRST_REQUEST_RECHECK_MS, firstRequestStatus, type FirstRequestStatus } from '../../../src/first-request.js';
import { formatUtc, relativeTime } from '../../../src/user-management/shared.js';
import { FirstRequestStep, watchWhileLooking } from './first-request.js';

function watched(t: TestContext) {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  // node:test put its mock timers back after each case; so does this.
  t.onTestFinished(() => { vi.useRealTimers(); });
  const tab = { window: new EventTarget(), document: Object.assign(new EventTarget(), { visibilityState: 'visible' }) };
  const seen = { checks: 0, stopped: 0 };
  const watch = watchWhileLooking(
    tab,
    () => {
      seen.checks += 1;
    },
    () => {
      seen.stopped += 1;
    },
  );
  return { tab, seen, watch };
}

describe("the first request's re-checks", () => {

  it('stop after ten minutes with no one looking, until someone does', (t) => {
    const { tab, seen, watch } = watched(t);
    vi.advanceTimersByTime(FIRST_REQUEST_RECHECK_MS * (FIRST_REQUEST_MAX_RECHECKS - 1));
    assert.deepEqual(seen, { checks: FIRST_REQUEST_MAX_RECHECKS - 1, stopped: 0 });
    vi.advanceTimersByTime(FIRST_REQUEST_RECHECK_MS);
    assert.deepEqual(seen, { checks: FIRST_REQUEST_MAX_RECHECKS, stopped: 1 });
    vi.advanceTimersByTime(FIRST_REQUEST_RECHECK_MS * 10);
    assert.equal(seen.checks, FIRST_REQUEST_MAX_RECHECKS, 'no checks once stopped');
    // A look (Check again, or coming back to the window) checks now and starts the count again.
    watch.look();
    assert.equal(seen.checks, FIRST_REQUEST_MAX_RECHECKS + 1);
    vi.advanceTimersByTime(FIRST_REQUEST_RECHECK_MS * FIRST_REQUEST_MAX_RECHECKS);
    assert.deepEqual(seen, { checks: FIRST_REQUEST_MAX_RECHECKS * 2 + 1, stopped: 2 });
    tab.window.dispatchEvent(new Event('focus'));
    vi.advanceTimersByTime(FIRST_REQUEST_RECHECK_MS);
    assert.equal(seen.checks, FIRST_REQUEST_MAX_RECHECKS * 2 + 3);
    watch.stop();
  });

  it('count only the checks made, so a hidden tab does not use up the time', (t) => {
    const { tab, seen, watch } = watched(t);
    tab.document.visibilityState = 'hidden';
    vi.advanceTimersByTime(FIRST_REQUEST_RECHECK_MS * FIRST_REQUEST_MAX_RECHECKS * 2);
    assert.deepEqual(seen, { checks: 0, stopped: 0 });
    watch.stop();
  });
});

const NOW = Date.parse('2026-10-22T12:00:00.000Z');
const owner: FixReader = { userManagement: true, can: () => true, canInstallWide: () => true };
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ').trim();
const LABEL = 'Point Claude Code (or any OpenAI or Anthropic SDK) at this gateway';
const list = parseCallList({
  data: [
    { id: 'span-ok', trajectoryId: 'trace 1/2', kind: 'provider_call', status: 'ok', keyId: 'key-1', startedAt: '2026-10-22T11:57:00.000Z', endedAt: '2026-10-22T11:58:00.000Z' },
    { id: 'span-404', trajectoryId: 'trace-404', kind: 'gateway_request_outcome', status: 'error', keyId: 'key-1', error: { httpStatus: 404, code: 'not_found', type: 'compiled_gateway', retryable: false } },
    { id: 'span-400', trajectoryId: 'trace-400', kind: 'gateway_request_outcome', status: 'error', keyId: 'key-1', error: { httpStatus: 400, code: 'invalid_request', type: 'compiled_gateway', retryable: false } },
    { id: 'span-402', trajectoryId: 'trace-402', kind: 'gateway_request_outcome', status: 'error', keyId: 'key-1', error: { httpStatus: 402, code: 'budget_exceeded', type: 'compiled_gateway', retryable: false } },
    { id: 'span-timeout', trajectoryId: 'trace-timeout', kind: 'provider_call', status: 'error', keyId: 'key-1', error: { httpStatus: null, code: null, type: 'Timeout', retryable: null } },
    { id: 'span-400p', trajectoryId: 'trace-400p', kind: 'provider_call', status: 'error', keyId: 'key-1', error: { httpStatus: 400, code: null, type: 'invalid_request_error', retryable: false } },
    { id: 'span-cancel', trajectoryId: 'trace-cancel', kind: 'provider_call', status: 'error', keyId: 'key-1', error: { httpStatus: null, code: null, type: 'Abort', retryable: null } },
  ],
  directory: { keys: { 'key-1': { name: 'Claude Code', state: 'active' } }, users: {}, workspaces: {} },
});
const call = (id: string) => list.data.find((row) => row.id === id)!;
const statusOf = (...ids: string[]) => firstRequestStatus(ids.map(call), undefined, ids.map(call).filter((row) => row.status === 'error'));

function render(status: FirstRequestStatus | null, options: { stoppedAt?: string | null; reader?: FixReader | null; canOpenRequests?: boolean } = {}) {
  return renderToStaticMarkup(
    <FirstRequestStep
      label={LABEL}
      keyId="key-1"
      status={status}
      stoppedAt={options.stoppedAt ?? null}
      directory={list.directory}
      reader={options.reader === undefined ? owner : options.reader}
      canOpenRequests={options.canOpenRequests ?? true}
      now={NOW}
      onCheckAgain={() => undefined}
    />,
  );
}



test('a served request ticks the step, says when, and opens it in Observability', () => {
  const html = render(statusOf('span-ok', 'span-404'));
  assert.match(html, /^<li class="checklist-step done"><span class="checklist-mark" aria-hidden="true">✓<\/span>/);
  assert.match(text(html), new RegExp(`Served a request ${relativeTime('2026-10-22T11:58:00.000Z', NOW)} ?\\.`));
  assert.match(html, new RegExp(`title="${formatUtc('2026-10-22T11:58:00.000Z')}"`));
  assert.match(html, /<a class="doc-link" href="\/observability\/\?request=span-ok">Open it in Observability<\/a>/);
  assert.doesNotMatch(html, /What to do|Stopped checking/);
  // Served wins, so the refusal is not mentioned.
  assert.doesNotMatch(text(html), /refused/);
  // A reader of its own keys only: the key's window, which lists its calls.
  assert.match(render(statusOf('span-ok'), { canOpenRequests: false }), /<a class="doc-link" href="\/api-keys\/\?key=key-1">Open the key<\/a>/);
  assert.doesNotMatch(render(statusOf('span-ok'), { canOpenRequests: false, reader: { ...owner, can: () => false } }), /<a /);
});

test('a refusal says why, what to do and what else happened, with buttons to fix it', () => {
  const html = render(statusOf('span-404', 'span-400', 'span-cancel'));
  assert.match(
    text(html),
    /The latest request was refused: 404 not_found\. Other recent requests: 400 invalid_request\. What to do The gateway has no route or resource at this path/,
  );
  assert.match(html, /href="\/models\/">Open Models<\/a><a class="btn btn-secondary" href="\/providers\/">Open Providers<\/a>/);
  assert.match(html, /href="\/observability\/\?request=span-404">Open it in Observability<\/a>/);
  assert.doesNotMatch(html, /class="checklist-step done"/);
});

test('a refusal over the key\'s limits opens the key once, from What to do', () => {
  const html = render(statusOf('span-402'), { canOpenRequests: false });
  assert.match(html, /href="\/api-keys\/\?key=key-1">Open the key<\/a>/);
  assert.equal(html.match(/Open the key/g)?.length, 1);
});


test('a cancelled stream reads as no alarm', () => {
  assert.match(
    text(render(statusOf('span-cancel'))),
    /The latest request stopped before it finished: the client disconnected, or it ran out of time\. Waiting for one to be served\.$/,
  );
});

test('once the checks stop, the step says when and offers to check again, unless it was served', () => {
  const stopped = render({ kind: 'waiting' }, { stoppedAt: '2026-10-22T11:50:00.000Z' });
  assert.match(text(stopped), new RegExp(`Stopped checking at ${formatUtc('2026-10-22T11:50:00.000Z')}\\. Check again$`));
  assert.match(stopped, /<button type="button" class="btn btn-secondary">Check again<\/button>/);
  assert.doesNotMatch(render(statusOf('span-ok'), { stoppedAt: '2026-10-22T11:50:00.000Z' }), /Check again/);
});
