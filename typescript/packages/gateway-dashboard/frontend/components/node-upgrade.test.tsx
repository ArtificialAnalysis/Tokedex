/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { test, vi } from 'vitest';
import type { ReactNode } from 'react';
import { readUpgrade } from '../../src/node-upgrade.js';
import { parseRelease } from '../../src/user-management/shared.js';
import * as gateway from './gateway.js';
import { NodeUpgrade, submitUpgrade, UpgradeFallback, UpgradeImpact, UpgradeReconnect } from './node-upgrade.js';

const request = vi.hoisted(() => vi.fn());
vi.mock('./gateway.js', async (load) => ({
  ...await load<typeof gateway>(),
  useGateway: () => ({ request }),
}));
vi.mock('./user-management/features.js', () => ({ useRequiredUserManagement: () => ({}) }));
vi.mock('./user-management/modal.js', () => ({ Modal: ({ children }: { children: ReactNode }) => children }));

const current = '0.9.2';

test('confirming a rotated session returns to review without retrying the old ticket', async () => {
  const calls: string[] = [];
  const expired = async () => {
    calls.push('submit');
    throw new gateway.HttpError(403, 'Sign in again', 'reauthentication_required');
  };
  const confirm = async () => { calls.push('confirm'); };
  assert.equal(await submitUpgrade(expired, confirm), 'recheck');
  assert.deepEqual(calls, ['submit', 'confirm']);
  await assert.rejects(submitUpgrade(async () => { throw new Error('lost reply'); }, confirm), /lost reply/);
  assert.equal(await submitUpgrade(async () => null, confirm), 'unknown');
  assert.equal(await submitUpgrade(async () => { throw new gateway.HttpError(409, 'Expired'); }, confirm), 'refused');
  assert.equal(await submitUpgrade(async () => { throw new gateway.HttpError(403, 'Sign in', 'reauthentication_required'); },
    async () => { throw new Error('cancelled'); }), 'refused');
  assert.deepEqual(calls, ['submit', 'confirm']);
});
const target = '0.10.0';
const ticket = '01234567-89ab-4cde-8123-abcdef123456';
const counts = { added: 2, changed: 4, removed: 1, conflicts: 0 };

test('managed updates require an explicit launcher and stable installed versions', () => {
  const release = { object: 'release', catalogue: null, version: current, update: { state: 'off' } };
  for (const launcher of [undefined, null, {}, { cliVersion: 'latest' }, { cliVersion: current, previous: 'unexpected' }]) {
    assert.equal(parseRelease({ ...release, launcher }).launcher, undefined);
  }
  const launcher = { cliVersion: '0.9.1', previous: 'upgraded' };
  assert.deepEqual(parseRelease({ ...release, launcher }).launcher, launcher);
  assert.equal(parseRelease({ ...release, version: 'source', launcher }).launcher, undefined);
});

test('the upgrade review distinguishes a gateway-only restart from an included catalogue change', () => {
  const unchanged = readUpgrade({ state: 'unchanged', target, ticket, counts: { added: 0, changed: 0, removed: 0, conflicts: 0 } }, current);
  assert.ok('ticket' in unchanged);
  assert.match(renderToStaticMarkup(<UpgradeImpact result={unchanged} />), /No catalogue changes/);
  const adopts = readUpgrade({ state: 'adopts', target, ticket, counts }, current);
  assert.ok('ticket' in adopts);
  const html = renderToStaticMarkup(<UpgradeImpact result={adopts} />);
  assert.match(html, /2 new · 4 updated · 1 removed/);
  assert.match(html, /includes the catalogue update/);
  assert.ok(!html.includes(ticket));
});

test('conflicts and unverifiable checks offer guidance without an upgrade grant', () => {
  const reply = { state: 'adopts', target, ticket, counts };
  const conflict = { ...counts, conflicts: 1 };
  const review = readUpgrade({ ...reply, state: 'review', counts: conflict }, current);
  assert.ok(!('ticket' in review));
  for (const result of [review, readUpgrade({ ...reply, state: 'blocked', counts: { ...counts, conflicts: 2 } }, current)]) {
    const html = renderToStaticMarkup(<><UpgradeImpact result={result} /><UpgradeFallback result={result} /></>);
    assert.match(html, result === review ? /Resolve 1 custom model conflict before/u : /Resolve 2 custom model conflicts before/u);
    assert.match(html, result === review
      ? /upgrades\/\?platform=npm#approve-a-catalogue-change.*Review model changes/u
      : /upgrades\/\?platform=npm#with-the-cli-on-node.*Review Node upgrade steps/u);
    if (result !== review) assert.doesNotMatch(html, /approve-a-catalogue-change/u);
    assert.doesNotMatch(html, /Copy (?:[a-z]+ )?command|Copy prompt|gateway run\b|Upgrade now/u);
  }
  const blocked = readUpgrade({ state: 'blocked', target }, current);
  const html = renderToStaticMarkup(<><UpgradeImpact result={blocked} /><UpgradeFallback result={blocked} /></>);
  assert.match(html, /Keep this version running.*Review Node upgrade steps/u);
  assert.doesNotMatch(html, /approve-a-catalogue-change|Upgrade now|Copy (?:[a-z]+ )?command|Copy prompt|gateway run\b/u);
  for (const change of [
    { target: current }, { target: '0.9.1' }, { target: '0.10.0-rc.1' }, { target: '0.10.0 && echo' },
    { counts: conflict }, { counts: null }, { counts: { ...counts, changed: 1.5 } }, { ticket: '-'.repeat(36) },
    { state: 'blocked' }, { state: 'unchanged' },
  ]) {
    assert.ok(!('ticket' in readUpgrade({ ...reply, ...change }, current)));
  }
});

test('reopening managed updates offers current gateway verification without checking npm or submitting an upgrade', () => {
  const launcher = { cliVersion: current };
  const release = parseRelease({ object: 'release', version: current, launcher, catalogue: null, update: { state: 'off' } });
  const html = renderToStaticMarkup(<NodeUpgrade release={release} launcher={launcher} onClose={() => {}} />);
  assert.match(html.split('<details')[0]!, /Verify gateway/u);
  assert.doesNotMatch(html, /Verify upgrade|Upgrade now/u);
  assert.match(html, /Check for updates/u);
  assert.match(html, /Background checks are off.*npm once.*downloads.*local data.*You decide/u);
  assert.equal(request.mock.calls.length, 0);
});

test('a reduced-service reconnect keeps the next start and reload actions without claiming readiness', () => {
  for (const status of ['ready', 'degraded'] as const) {
    const html = renderToStaticMarkup(<UpgradeReconnect target={target} status={status} />);
    assert.ok(html.includes(`npx @tokedex/cli@${target} gateway run`));
    assert.match(html, /Reload dashboard/u);
    assert.match(html, /<details[^>]*><summary>Next time you start Tokedex<\/summary>.*gateway run.*<\/details>/u);
    assert.doesNotMatch(html, /<details[^>]* open/u);
    assert.doesNotMatch(html.split('<details')[0]!, /gateway run/u);
    if (status === 'degraded') {
      assert.match(html, /Gateway reconnected with reduced service/u);
      assert.match(html, /Before sending requests.*startup log.*pending custom models/u);
      assert.doesNotMatch(html, /is ready|Upgrade complete/u);
    } else {
      assert.match(html, /Reconnected.*is ready/u);
    }
  }
});
