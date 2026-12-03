import assert from 'node:assert/strict';
import { test } from 'vitest';
import { formatCatalogueRecovery, formatReady, formatRequestLine, formatStartupDetails, formatWarning, type TerminalStyle } from './cli-terminal.js';
import type { RequestLogEntry } from './logging/logger.js';

const PLAIN: TerminalStyle = { color: false, width: 80, home: '/home/operator' };
const COLOR: TerminalStyle = { ...PLAIN, color: true };
const AT = new Date(2001, 1, 3, 4, 5, 6);

test('the recovery banner wraps the diagnosis without altering a copyable command', () => {
  const command = 'node --env-file-if-exists=.env typescript/packages/gateway/dist/cli.js catalogue status --json';
  const message = ['The stored catalogue is a recognized predecessor. The detached router transition requires approval.',
    '', '1. Check catalogue status (read-only).', `   ${command}`, '', 'Details', '  Operator data retained.'].join('\n');
  const styled = formatCatalogueRecovery({ ...COLOR, width: 40 }, message);
  assert.ok(styled.includes('▲') && styled.includes('\x1b['));
  assert.ok(styled.includes(`\n    ${command}\n`));
  assert.ok(styled.includes('recognized\n  predecessor.'));
  assert.ok(!formatCatalogueRecovery(PLAIN, message).includes('\x1b'));
});

const ENTRY: RequestLogEntry = {
  id: 'request-1',
  route: 'compiled:invented.dialect',
  model: 'invented-model',
  deploymentId: 'invented-deployment',
  status: 200,
  latencyMs: 1908,
  stream: true,
};


test('without colour no escape sequence is written', () => {
  const output = [
    formatStartupDetails(PLAIN, {
      custody: { tier: 'file', source: 'default', location: '/home/operator/state/kek.json', defends: 'a stolen database', doesNotDefend: 'a reader of the filesystem' } as never,
      spendAlerts: 'spend alerts: in-app inbox; evaluates every 15 s',
      backendMode: 'embedded',
      backends: ['config store: file /home/operator/state/config.json', 'queue: in-memory'],
    }),
    formatWarning(PLAIN, '[tokedex] something is unset'),
    formatReady(PLAIN, { base: 'http://127.0.0.1:4000', dashboard: 'http://127.0.0.1:4000' }),
    formatRequestLine(PLAIN, ENTRY, AT),
  ].join('\n');
  assert.ok(!output.includes('\x1b'));
  assert.ok(formatRequestLine(COLOR, ENTRY, AT).includes('\x1b['));
});

test('the custody tier is never named without what it does not defend against', () => {
  const output = formatStartupDetails(PLAIN, {
    custody: { tier: 'file', source: 'default', location: '/home/operator/state/kek.json', defends: 'a stolen database', doesNotDefend: 'a reader of the filesystem' } as never,
    spendAlerts: 'spend alerts: in-app inbox; evaluates every 15 s',
    backendMode: 'embedded',
    backends: ['config store: file /home/operator/state/config.json', 'queue: in-memory'],
  });
  assert.match(output, /Key custody {2}file \(default\)/u);
  assert.match(output, /key +~\/state\/kek\.json/u);
  assert.match(output, /defends against +a stolen database/u);
  assert.match(output, /does NOT defend against {2}a reader of the filesystem/u);
  assert.match(output, /· in-app inbox\n {2}· evaluates every 15 s/u);
  assert.match(output, /State {2}embedded\n {2}config store {2}file ~\/state\/config\.json\n {2}queue {9}in-memory/u);
});

test('a warning loses its prefix and wraps; a structured event stays whole', () => {
  const warning = formatWarning({ ...PLAIN, width: 40 }, `[tokedex] ${'word '.repeat(12).trim()}`);
  assert.ok(warning.startsWith('  ▲ word word'));
  assert.ok(warning.split('\n').every((line) => line.length <= 40));
  assert.equal(warning.split('\n').length, 2);
  const event = JSON.stringify({ event: 'operator_entry_disabled' });
  assert.equal(formatWarning(PLAIN, event), event);
});


test('an ordinary start reports a configured key without showing one', () => {
  const output = formatReady(PLAIN, { base: 'http://0.0.0.0:4000', dashboard: 'https://gateway.example.test' });
  assert.match(output, /Master key {2}configured \(not displayed\)/u);
  assert.match(output, /Dashboard {2}https:\/\/gateway\.example\.test\//u);
  assert.match(output, /API {8}http:\/\/0\.0\.0\.0:4000\/v1/u);
  assert.match(output, /Control {4}http:\/\/0\.0\.0\.0:4000\/control/u);
});

test('a request is one line: when, status, duration, what was asked for and what served it', () => {
  assert.equal(
    formatRequestLine(PLAIN, { ...ENTRY, usage: { inputTokens: 1234, outputTokens: 56, totalTokens: 1290 } }, AT),
    '  04:05:06   200    1.91s  invented-model → invented-deployment  invented.dialect · stream · 1.2k in, 56 out',
  );
  assert.match(formatRequestLine(PLAIN, { ...ENTRY, latencyMs: 42, stream: false }, AT), / {5}42ms {2}invented-model .* invented\.dialect$/u);
  assert.match(formatRequestLine(PLAIN, { ...ENTRY, latencyMs: 61_500 }, AT), / 1m02s /u);
});

test('a failure is named on a second line, and a stream that failed after 200 is marked', () => {
  const error = { kind: 'Provider', subkind: 'RateLimited', code: 'invented_code', message: 'the provider refused', requestId: 'upstream-1' };
  const refused = formatRequestLine(PLAIN, { ...ENTRY, status: 429, error }, AT).split('\n');
  assert.match(refused[0]!, / {2}429 /u);
  assert.equal(refused.slice(1).map((line) => line.trim()).join(' '), 'Provider/RateLimited invented_code: the provider refused (request upstream-1)');
  assert.ok(refused.slice(1).every((line) => line.startsWith('            ') && line.length <= PLAIN.width));
  assert.match(formatRequestLine(PLAIN, { ...ENTRY, error }, AT), /✗200/u);
  assert.match(formatRequestLine(COLOR, { ...ENTRY, status: 502 }, AT), /\x1b\[31;1m 502/u);
  assert.match(formatRequestLine(COLOR, { ...ENTRY, status: 429, error }, AT), /\x1b\[33;1m 429/u, 'a refusal the caller caused is not an alarm');
  assert.equal(
    formatRequestLine(PLAIN, { id: 'request-2', route: 'compiled:invented.dialect', model: '', status: 401, latencyMs: 1, stream: false }, AT),
    '  04:05:06   401      1ms  invented.dialect',
  );
});
