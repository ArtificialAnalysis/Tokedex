import assert from 'node:assert/strict';
import { test } from 'vitest';
import { GatewayError } from '@tokedex/engine';
import { formatDeclarativeSpendAlertsNotice, formatStandaloneBanner, formatStartupFailure, formatSuppliedMasterKeyNotice } from './cli-output.js';

const SENTINEL = 'sentinel-new-master-key';

test('ordinary startup output reports a configured key without disclosing it', () => {
  const stdout = formatStandaloneBanner('127.0.0.1', 4000);
  const stderr = '';

  assert.match(stdout, /master key: configured \(not displayed\)/);
  assert.doesNotMatch(`${stdout}\n${stderr}`, new RegExp(SENTINEL));
});


test('the startup banner gives the dashboard at an address the Host check answers', () => {
  for (const wildcard of ['0.0.0.0', '::']) {
    const stdout = formatStandaloneBanner(wildcard, 4000);
    assert.match(stdout, /dashboard: +http:\/\/127\.0\.0\.1:4000\/ /, wildcard);
    assert.ok(stdout.includes(`listening on http://${wildcard}:4000`), 'the bind address stays visible');
  }

  const published = formatStandaloneBanner('0.0.0.0', 4000, 'https://gateway.example.test');
  assert.match(published, /dashboard: +https:\/\/gateway\.example\.test\/ /);

  assert.match(formatStandaloneBanner('0.0.0.0', 4000, '  '), /dashboard: +http:\/\/127\.0\.0\.1:4000\/ /, 'a blank value counts as unset');
});


test('the supplied-key notice reports the source without disclosing the key', () => {
  const line = formatSuppliedMasterKeyNotice('TOKEDEX_MASTER_KEY');
  assert.match(line, /TOKEDEX_MASTER_KEY \(not displayed\)/);
  assert.doesNotMatch(line, new RegExp(SENTINEL));
});

test('a startup failure names what caused it, and every failure a failed cleanup gathered', () => {
  assert.equal(formatStartupFailure(new GatewayError('Configuration', 'bad config')), 'gateway: bad config');
  const opened = new Error('access store at /data/access.sqlite could not be opened', { cause: new Error('SQLITE_CANTOPEN: unable to open database file') });
  assert.equal(formatStartupFailure(opened), 'gateway: access store at /data/access.sqlite could not be opened: SQLITE_CANTOPEN: unable to open database file');
  const cleanup = new AggregateError([opened, new Error('journal did not close')], 'startup cleanup failed');
  assert.equal(formatStartupFailure(cleanup), [
    'gateway: startup cleanup failed',
    '  access store at /data/access.sqlite could not be opened: SQLITE_CANTOPEN: unable to open database file',
    '  journal did not close',
  ].join('\n'));
});

test('a --config gateway says which spend-alert settings it ignores, naming each and never its value', () => {
  assert.equal(formatDeclarativeSpendAlertsNotice({ TOKEDEX_SMTP_HOST: '', HOME: '/home/op' }), undefined);
  const notice = formatDeclarativeSpendAlertsNotice({ TOKEDEX_SMTP_URL: `smtp://u:${SENTINEL}@mail.example.com`, TOKEDEX_SPEND_ALERTS_EVALUATE_INTERVAL_MS: '0' });
  assert.equal(notice, '[tokedex] TOKEDEX_SMTP_URL, TOKEDEX_SPEND_ALERTS_EVALUATE_INTERVAL_MS are set, but a --config gateway has no budgets, so it sends no spend alerts; start it without --config to use them');
  assert.doesNotMatch(notice ?? '', new RegExp(`${SENTINEL}|mail\\.example`));
});
