// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseCallList, parseTraceDetail } from '../../src/client.js';
import type { FixReader } from '../../src/failure-guide.js';
import { RefusalKey, RefusedCard, RefusedOnlyUsage, RefusedSpan, refusalFixKey } from './refusals.js';

const detail = parseTraceDetail({
  id: 'trace-r',
  title: 'Gateway request rejected',
  status: 'error',
  calls: [
    {
      id: 'span-404',
      trajectoryId: 'trace-r',
      kind: 'gateway_request_outcome',
      provider: null,
      model: null,
      endpoint: 'chat_completions',
      status: 'error',
      startedAt: '2026-10-16T09:00:00.000Z',
      error: { httpStatus: 404, code: 'not_found', type: 'compiled_gateway', retryable: false },
    },
  ],
});
const span = detail.calls[0]!;
const calls = parseCallList({
  data: [{ id: 'span-404', trajectoryId: 'trace-r', kind: 'gateway_request_outcome', status: 'error', keyId: 'key-1', error: { httpStatus: 404, code: 'not_found' } }],
  directory: { keys: { 'key-1': { name: 'my-laptop', state: 'active' } }, users: {}, workspaces: {} },
});
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const owner: FixReader = { userManagement: true, can: () => true, canInstallWide: () => true };

test('a missing-model refusal displays bounded escaped client text in the request card and span', () => {
  const requestedModel = '<script>invented-😀</script>';
  const refused = parseTraceDetail({ ...detail, calls: [{ ...span, requestedModel: `${requestedModel}\u0000\u001b${'x'.repeat(200)}`, error: { ...span.error, code: 'model_not_found' } }] }).calls[0]!;
  assert.equal(refused.requestedModel, `${requestedModel}${'x'.repeat(128 - Array.from(requestedModel).length)}`);
  for (const html of [
    renderToStaticMarkup(<RefusedCard refusals={[{ span: refused, call: undefined }]} directory={undefined} reader={owner} />),
    renderToStaticMarkup(<RefusedSpan span={refused} keyName="—" fixKey={null} reader={owner} />),
  ]) {
    assert.match(html, /Requested model/);
    assert.match(html, /&lt;script&gt;invented-😀&lt;\/script&gt;/);
    assert.doesNotMatch(html, /<script>|\u0000|\u001b/u);
  }
  assert.equal(span.requestedModel, undefined);
});


test('the Refused card shows the status, code, API and key name in place of model and tool tables', () => {
  const html = text(renderToStaticMarkup(<RefusedCard refusals={[{ span, call: calls.data[0] }]} directory={calls.directory} reader={owner} />));
  assert.match(html, /^Refused The gateway refused this request, and no model call was recorded for it, so there is no model, tokens or text\./);
  assert.match(html, /HTTP status 404 Code not_found API chat_completions Key my-laptop/);
  assert.doesNotMatch(html, /Text not captured|No activity recorded/);
  // Until the call list is read, or for a request refused with no key it could authenticate.
  assert.match(text(renderToStaticMarkup(<RefusedCard refusals={[{ span, call: undefined }]} directory={undefined} reader={owner} />)), /Key — What to do/);
});


test('without an attributed key, a refusal shows the span\'s own key label or hash', () => {
  const labelled = { ...span, keyLabel: 'ci-runner', keyHash: 'kh_1' };
  // The call list not read (or unreadable), or a refusal recorded without attribution.
  assert.equal(text(renderToStaticMarkup(<RefusalKey span={labelled} call={undefined} directory={undefined} />)), 'ci-runner');
  const unattributed = { ...calls.data[0]!, keyId: null };
  assert.equal(text(renderToStaticMarkup(<RefusalKey span={{ ...span, keyHash: 'kh_1' }} call={unattributed} directory={calls.directory} />)), 'kh_1');
  assert.match(text(renderToStaticMarkup(<RefusedCard refusals={[{ span: labelled, call: undefined }]} directory={undefined} reader={owner} />)), /Key ci-runner What to do/);
});


test('usage with only refusals says how many reached the gateway and links to why', () => {
  const link = <a href="/observability/?status=error">See why in Observability</a>;
  const html = renderToStaticMarkup(<RefusedOnlyUsage refused={7} link={link} />);
  assert.match(text(html), /^No provider calls yet 7 requests reached the gateway and were refused before any provider call\. See why in Observability ?\.$/);
  assert.match(html, /<a href="\/observability\/\?status=error">/);
  assert.match(text(renderToStaticMarkup(<RefusedOnlyUsage refused={1} link={link} />)), /1 request reached the gateway and was refused/);
  // A reader who cannot open the trace list is not sent to it.
  const unlinked = renderToStaticMarkup(<RefusedOnlyUsage refused={7} />);
  assert.equal(text(unlinked), 'No provider calls yet 7 requests reached the gateway and were refused before any provider call.');
  assert.doesNotMatch(unlinked, /<a /);
});

test('each refusal says what to do, with buttons to the pages that fix it', () => {
  const html = renderToStaticMarkup(<RefusedCard refusals={[{ span, call: calls.data[0] }]} directory={calls.directory} reader={owner} />);
  assert.match(text(html), /What to do The gateway has no route or resource at this path: for example a wrong URL path, or a model group that is not installed\./);
  assert.match(html, /<a class="btn btn-secondary" href="\/models\/">Open Models<\/a><a class="btn btn-secondary" href="\/providers\/">Open Providers<\/a>/);
  assert.match(html, /href="\/docs\/errors-and-limits\/"/);
  // The span list says the same.
  const pane = renderToStaticMarkup(<RefusedSpan span={span} keyName="my-laptop" fixKey={refusalFixKey(calls.data[0], calls.directory, false)} reader={owner} />);
  assert.match(text(pane), /request and response text\. What to do The gateway has no route or resource at this path/);
  assert.match(pane, /href="\/models\/"/);
});



test('a refusal under a code the store does not hold keeps its fields and says nothing more', () => {
  const unknown = { ...span, error: { httpStatus: 409, code: 'edit_conflict', type: 'compiled_gateway', retryable: false } };
  const html = text(renderToStaticMarkup(<RefusedCard refusals={[{ span: unknown, call: undefined }]} directory={undefined} reader={owner} />));
  assert.match(html, /HTTP status 409 Code edit_conflict/);
  assert.doesNotMatch(html, /What to do/);
});

test('the refused key opens its own window only where the reader can read it', () => {
  const budget = { ...span, error: { httpStatus: 402, code: 'budget_exceeded', type: 'compiled_gateway', retryable: false } };
  const card = (directory: Parameters<typeof refusalFixKey>[1]) => renderToStaticMarkup(<RefusedCard refusals={[{ span: budget, call: calls.data[0] }]} directory={directory} reader={owner} />);
  // A key the reader may not read.
  const unreadable = card({ keys: {}, users: {}, workspaces: {} });
  assert.match(text(unreadable), /Ask an administrator to check the key\./);
  assert.doesNotMatch(unreadable, /\/api-keys\/\?key=/);
  // Before the call list is read, or for a refusal with no key: the key list.
  assert.equal(refusalFixKey(undefined, calls.directory, false), null);
  assert.equal(refusalFixKey({ ...calls.data[0]!, keyId: null }, calls.directory, false), null);
  assert.match(renderToStaticMarkup(<RefusedCard refusals={[{ span: budget, call: undefined }]} directory={undefined} reader={owner} />), /href="\/api-keys\/">Open API keys<\/a>/);
  // While the call list is read, no key page is offered or asked about.
  const pending = renderToStaticMarkup(<RefusedCard refusals={[{ span: budget, call: undefined }]} directory={undefined} reader={owner} keysPending />);
  assert.match(text(pending), /A spending budget that applies to this key refused the request/);
  assert.doesNotMatch(pending, /api-keys|Ask an administrator/);
});
