// A replica's spend-alert settings from its environment: an SMTP server as a
// URL or as parts, a sender, TLS and the two intervals. A malformed value
// refuses the boot naming the variable and never the value, and the banner
// names the server, never a credential.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { GatewayError } from '@tokedex/engine';
import { formatSpendAlertsLine, readSpendAlertsConfig } from './config.js';

// Distinctive values no message may repeat.
const PASSWORD = 'canary-smtp-password-7c1d';
const USER = 'canary-smtp-user@mail.example.com';

function refusal(env: Record<string, string>, variable: string): void {
  assert.throws(() => readSpendAlertsConfig(env), (error: unknown) => {
    assert.ok(error instanceof GatewayError, String(error));
    assert.equal(error.kind, 'Configuration');
    assert.ok(error.message.includes(variable), `"${error.message}" names ${variable}`);
    for (const value of Object.values(env)) {
      if (value.length >= 6 && !value.startsWith('TOKEDEX_')) assert.equal(error.message.includes(value), false, `"${error.message}" repeats a value`);
    }
    assert.equal(error.message.includes(PASSWORD), false);
    return true;
  }, JSON.stringify(Object.keys(env)));
}

describe('spend alerts: configuration', () => {
  it('runs with the inbox and Slack, evaluating every 15 s and delivering every 5 s, when nothing is set', () => {
    assert.deepEqual(readSpendAlertsConfig({}), { smtp: null, evaluateIntervalMs: 15_000, deliveryIntervalMs: 5_000 });
    // A blank value is an unexpanded `${VAR}`, not a setting.
    assert.equal(readSpendAlertsConfig({ TOKEDEX_SMTP_HOST: '  ', TOKEDEX_SMTP_FROM: '' }).smtp, null);
  });


  it('reads a server from its parts, STARTTLS on 587 unless told otherwise', () => {
    const base = { TOKEDEX_SMTP_HOST: 'smtp.example.com', TOKEDEX_SMTP_FROM: '"Gateway" <alerts@example.com>' };
    assert.deepEqual(readSpendAlertsConfig(base).smtp, { host: 'smtp.example.com', port: 587, tls: 'starttls', auth: null, from: { name: 'Gateway', address: 'alerts@example.com' } });
    assert.equal(readSpendAlertsConfig({ ...base, TOKEDEX_SMTP_PORT: '465' }).smtp?.tls, 'implicit');
    assert.deepEqual(readSpendAlertsConfig({ ...base, TOKEDEX_SMTP_USER: USER, TOKEDEX_SMTP_PASSWORD: PASSWORD }).smtp?.auth, { user: USER, password: PASSWORD });
    assert.equal(readSpendAlertsConfig({ ...base, TOKEDEX_SMTP_HOST: '2001:db8::25' }).smtp?.host, '2001:db8::25');
    // No TLS carries credentials only to this machine.
    assert.equal(readSpendAlertsConfig({ ...base, TOKEDEX_SMTP_HOST: '127.0.0.1', TOKEDEX_SMTP_TLS: 'none', TOKEDEX_SMTP_USER: USER, TOKEDEX_SMTP_PASSWORD: PASSWORD }).smtp?.tls, 'none');
    assert.equal(readSpendAlertsConfig({ ...base, TOKEDEX_SMTP_TLS: 'none' }).smtp?.tls, 'none', 'no credentials to protect');
  });

  it('refuses a malformed server, naming the variable and never its value', () => {
    const from = { TOKEDEX_SMTP_FROM: 'alerts@example.com' };
    refusal({ ...from, TOKEDEX_SMTP_URL: `smtp://u:${PASSWORD}@mail.example.com`, TOKEDEX_SMTP_HOST: 'mail.example.com' }, 'TOKEDEX_SMTP_HOST');
    refusal({ ...from, TOKEDEX_SMTP_URL: `smtp://u:${PASSWORD}@mail.example.com?debug=true` }, 'TOKEDEX_SMTP_URL');
    refusal({ ...from, TOKEDEX_SMTP_URL: `https://u:${PASSWORD}@mail.example.com` }, 'TOKEDEX_SMTP_URL');
    refusal({ ...from, TOKEDEX_SMTP_URL: `smtp://:${PASSWORD}@mail.example.com` }, 'TOKEDEX_SMTP_URL');
    refusal({ ...from, TOKEDEX_SMTP_URL: `smtp://u:${PASSWORD}@mail.example.com/relay` }, 'TOKEDEX_SMTP_URL');
    refusal({ ...from, TOKEDEX_SMTP_URL: `smtps://u:${PASSWORD}@mail.example.com`, TOKEDEX_SMTP_TLS: 'starttls' }, 'TOKEDEX_SMTP_TLS');
    refusal({ ...from, TOKEDEX_SMTP_URL: `smtp://u:${PASSWORD}@mail.example.com`, TOKEDEX_SMTP_PASSWORD: PASSWORD }, 'TOKEDEX_SMTP_PASSWORD');
    refusal({ ...from, TOKEDEX_SMTP_HOST: 'smtp://mail.example.com' }, 'TOKEDEX_SMTP_HOST');
    refusal({ ...from, TOKEDEX_SMTP_HOST: 'mail.example.com:25' }, 'TOKEDEX_SMTP_HOST');
    refusal({ ...from, TOKEDEX_SMTP_HOST: 'mail.example.com', TOKEDEX_SMTP_PORT: '70000' }, 'TOKEDEX_SMTP_PORT');
    refusal({ ...from, TOKEDEX_SMTP_HOST: 'mail.example.com', TOKEDEX_SMTP_PORT: 'smtp' }, 'TOKEDEX_SMTP_PORT');
    refusal({ ...from, TOKEDEX_SMTP_HOST: 'mail.example.com', TOKEDEX_SMTP_USER: USER }, 'TOKEDEX_SMTP_PASSWORD');
    refusal({ ...from, TOKEDEX_SMTP_HOST: 'mail.example.com', TOKEDEX_SMTP_TLS: 'sometimes' }, 'TOKEDEX_SMTP_TLS');
    refusal({ ...from, TOKEDEX_SMTP_HOST: 'mail.example.com', TOKEDEX_SMTP_TLS: 'none', TOKEDEX_SMTP_USER: USER, TOKEDEX_SMTP_PASSWORD: PASSWORD }, 'TOKEDEX_SMTP_TLS');
    refusal({ TOKEDEX_SMTP_HOST: 'mail.example.com' }, 'TOKEDEX_SMTP_FROM');
    refusal({ TOKEDEX_SMTP_PASSWORD: PASSWORD }, 'TOKEDEX_SMTP_PASSWORD');
    refusal({ TOKEDEX_SMTP_FROM: 'alerts@example.com' }, 'TOKEDEX_SMTP_FROM');
  });

  it('refuses a sender that is not one plain address, with or without a name', () => {
    const server = { TOKEDEX_SMTP_HOST: 'mail.example.com' };
    for (const from of [
      'alerts@example.com\r\nBcc: everyone@example.com',
      'alerts@example.com, boss@example.com',
      'Alerts <alerts@example.com> <other@example.com>',
      'Alerts',
      '"Al"erts" <alerts@example.com>',
      'Alerts <not-an-address>',
    ]) {
      refusal({ ...server, TOKEDEX_SMTP_FROM: from }, 'TOKEDEX_SMTP_FROM');
    }
  });


  it('describes the server, how Slack channels are added and the schedule in the banner, never a credential', () => {
    const line = formatSpendAlertsLine(readSpendAlertsConfig({
      TOKEDEX_SMTP_URL: `smtp://${encodeURIComponent(USER)}:${PASSWORD}@mail.example.com:2525`,
      TOKEDEX_SMTP_FROM: 'Spend Alerts <alerts@example.com>',
      TOKEDEX_SPEND_ALERTS_DELIVERY_INTERVAL_MS: '0',
    }), { addToSlack: true });
    assert.equal(line, 'spend alerts: email via mail.example.com:2525 (starttls) from alerts@example.com, credentials not displayed; Slack by pasted webhook or Add to Slack; evaluates every 15 s; this replica does not deliver');
    assert.equal(line.includes(PASSWORD) || line.includes(USER), false);
    assert.equal(
      formatSpendAlertsLine(readSpendAlertsConfig({ TOKEDEX_SPEND_ALERTS_EVALUATE_INTERVAL_MS: '0' }), { addToSlack: false }),
      'spend alerts: in-app inbox; email off (TOKEDEX_SMTP_* unset); Slack by pasted webhook only (Add to Slack needs an https TOKEDEX_PUBLIC_URL); this replica does not evaluate budgets; delivers every 5 s',
    );
    assert.match(
      formatSpendAlertsLine(readSpendAlertsConfig({ TOKEDEX_SMTP_HOST: '::1', TOKEDEX_SMTP_TLS: 'none', TOKEDEX_SMTP_FROM: 'a@example.com' }), { addToSlack: false }),
      /email via \[::1\]:587 \(NO TLS\) from a@example\.com; Slack by pasted webhook only /,
    );
  });

});
