/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CompiledModelGroupInventory } from '../../src/client.js';
import { ModelGroupServing } from './model-group-serving.js';

const route = (clientDialectId: string, available: boolean): CompiledModelGroupInventory['clientDialects'][number] => ({
  clientDialectId, available,
  ...(!available && { unavailableReason: 'no-ready-candidate' }),
  candidates: [{ modelId: 'fixture-member', groupId: 'fixture-group', available: true }],
  nativeBatch: [{ operation: 'responses', status: 'supported', available: false, unavailableReason: 'credentials-unavailable' }],
});
const row = (enabled: boolean, clientDialects: CompiledModelGroupInventory['clientDialects'], id = 'fixture'): CompiledModelGroupInventory => ({
  modelGroupId: id, publicModelId: `${id}-public`, enabled, listed: enabled,
  strategy: { id: 'fixture-strategy', version: '1' }, maxRequestNativeAttempts: 2,
  fallbackEligibleFailureClasses: [], clientDialects,
});
const render = (rows: readonly CompiledModelGroupInventory[]) => renderToStaticMarkup(<ModelGroupServing rows={rows} />);
const visibleSummary = (html: string) => html.split('<details')[0]!.replace(/<[^>]+>/g, ' ');

test('summarizes all, some, and no serving routes without treating ready candidates as a serving route', () => {
  assert.match(visibleSummary(render([row(true, [route('fixture.chat', true), route('fixture.messages', true)])])), /Serving.*2 of 2 routes serving/);
  assert.match(visibleSummary(render([row(true, [route('fixture.chat', true), route('fixture.messages', false)])])), /Partially serving.*1 of 2 routes serving/);
  assert.match(visibleSummary(render([row(true, [route('fixture.chat', false)])])), /Not serving.*0 of 1 routes serving/);
  assert.match(visibleSummary(render([row(false, [route('fixture.chat', true)])])), /Disabled.*0 of 1 routes serving/);
  assert.equal(render([]), '<span class="muted">—</span>');
  assert.equal(render([row(true, [])]), '<span class="muted">—</span>');
});

test('keeps failure reasons, Batch readiness and candidates in a closed native disclosure', () => {
  const html = render([row(true, [route('fixture.chat', false)])]);
  assert.match(html, /<details class="models-serving-details"><summary>Serving details<\/summary>/);
  assert.doesNotMatch(visibleSummary(html), /Native Batch|fixture-member|credentials|no-ready/);
  assert.match(html, /not serving \(no-ready-candidate\)/);
  assert.match(html, /provider credentials are unavailable/);
  assert.match(html, /fixture-member ready/);
});

test('keeps separate public addresses identifiable and includes disabled routes in mixed summaries', () => {
  const html = render([
    row(true, [route('fixture.chat', true)], 'first'),
    row(false, [route('fixture.chat', true)], 'second'),
  ]);
  assert.match(visibleSummary(html), /Partially serving.*1 of 2 routes serving/);
  assert.match(html, /first-public/);
  assert.match(html, /second-public/);
  assert.match(html, /fixture.chat<\/span>: disabled/);
});

test('does not advertise a ready router that this gateway cannot serve', () => {
  const unsupported = { ...route('fixture.unsupported', true), gatewayStatus: 'unsupported_by_gateway' as const };
  const disabled = { ...route('fixture.disabled', true), gatewayStatus: 'disabled' as const };
  assert.match(visibleSummary(render([row(true, [unsupported])])), /Not serving.*0 of 1 routes serving/);
  assert.match(render([row(true, [unsupported])]), /not serving \(unsupported by gateway\)/);
  assert.match(visibleSummary(render([row(true, [disabled])])), /Disabled.*0 of 1 routes serving/);
  assert.match(visibleSummary(render([row(true, [route('fixture.ready', true), unsupported])])), /Partially serving.*1 of 2 routes serving/);
});
