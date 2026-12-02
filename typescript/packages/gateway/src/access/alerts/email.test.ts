// One alert email, through the operator's SMTP server.
//
// Nodemailer is loaded on the first send, through the real dynamic import, and
// handed only options chosen here: a pool as wide as the sends one replica
// runs, bounded timeouts, no file or URL content, no logger, and a greeting
// name that is never this machine's. Each message goes to one plain mailbox,
// in object form, so no address parser can find a second recipient in it;
// its Message-ID is the delivery's id, and it is marked as automatic. A
// failure is classified by its codes alone: nothing the server says, the
// credentials it refused included, reaches the result.

import assert from 'node:assert/strict';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import type { SmtpConfig } from './config.js';
import {
  createEmailSender,
  smtpErrorResult,
  type AlertEmail,
  type EmailSender,
  type Mailer,
  type MailTransport,
  type SmtpTransportOptions,
} from './email.js';
import { startStubSmtp, type StubSmtp } from './alerts.fixtures.js';

const SMTP_USER = 'canary-smtp-user-31aa';
const SMTP_PASSWORD = 'canary-smtp-password-e90c';

const SMTP: SmtpConfig = {
  host: 'smtp.example.test',
  port: 2525,
  tls: 'starttls',
  auth: { user: SMTP_USER, password: SMTP_PASSWORD },
  from: { name: 'Spend Alerts', address: 'alerts@example.test' },
};

function message(overrides: Partial<AlertEmail> = {}): AlertEmail {
  return { id: 'dlv_01J9ZX0000000000000000DV01', to: 'ap@example.com', subject: 'Budget alert: the whole gateway reached 90% of its monthly budget', text: 'Spent: $90.00 of $100.00\n', ...overrides };
}

describe('email: what is handed to nodemailer', () => {
  it('loads the real nodemailer on the first send, and composes one message to one mailbox', async () => {
    const chosen: SmtpTransportOptions[] = [];
    const composed: Record<string, unknown>[] = [];
    // The real import, as the default loader does it; only the transport is
    // swapped, for nodemailer's own JSON one, so nothing is sent anywhere.
    const sender = createEmailSender({
      smtp: SMTP,
      maxConnections: 4,
      ehloName: 'gateway.example.com',
      timeouts: { connectionMs: 1_000, greetingMs: 2_000, socketMs: 3_000, sendMs: 4_000 },
      createTransport: (mailer, options) => {
        chosen.push(options);
        const json = mailer.createTransport({ jsonTransport: true } as unknown as SmtpTransportOptions);
        return {
          sendMail: async (mail) => {
            const info = (await json.sendMail(mail)) as { readonly message: string; readonly envelope: unknown };
            composed.push({ ...(JSON.parse(info.message) as Record<string, unknown>), envelope: info.envelope });
            return info;
          },
          close: () => json.close(),
        };
      },
    });
    try {
      assert.equal(chosen.length, 0, 'nothing is loaded before the first send');
      const result = await sender.send(message({ subject: 'Budget alert\r\nBcc: boss@example.com and‮more' }));
      assert.deepEqual(result, { kind: 'sent', status: null });
      assert.equal((await sender.send(message({ id: 'dlv_01J9ZX0000000000000000DV02' }))).kind, 'sent');
      assert.equal(chosen.length, 1, 'one transport, made once');
      assert.deepEqual(chosen[0], {
        pool: true,
        host: 'smtp.example.test',
        port: 2525,
        secure: false,
        requireTLS: true,
        ignoreTLS: false,
        auth: { user: SMTP_USER, pass: SMTP_PASSWORD },
        name: 'gateway.example.com',
        maxConnections: 4,
        maxRequeues: 0,
        connectionTimeout: 1_000,
        greetingTimeout: 2_000,
        socketTimeout: 3_000,
        dnsTimeout: 1_000,
        disableFileAccess: true,
        disableUrlAccess: true,
        logger: false,
        debug: false,
        transactionLog: false,
      });
      const [first] = composed;
      assert.ok(first !== undefined);
      assert.deepEqual(first['to'], [{ address: 'ap@example.com', name: '' }]);
      assert.deepEqual((first['envelope'] as { to: unknown }).to, ['ap@example.com']);
      assert.deepEqual(first['from'], { address: 'alerts@example.test', name: 'Spend Alerts' });
      assert.equal(first['messageId'], '<dlv_01J9ZX0000000000000000DV01@example.test>');
      assert.equal(first['subject'], 'Budget alert Bcc: boss@example.com and more', 'nothing in a subject can start a header of its own');
      assert.deepEqual(first['headers'], { 'Auto-Submitted': 'auto-generated' });
      assert.equal(first['bcc'], undefined);
      assert.equal(first['text'], 'Spent: $90.00 of $100.00\n');
      assert.equal(JSON.stringify(composed).includes(SMTP_PASSWORD), false, 'the password is the transport\'s, never a message\'s');
    } finally {
      await sender.close();
    }
  });


  it('refuses an address that is not a plain mailbox unsent, and loads nothing for it', async () => {
    let loads = 0;
    const sender = createEmailSender({
      smtp: SMTP,
      maxConnections: 1,
      ehloName: 'example.test',
      loadMailer: async () => {
        loads += 1;
        throw new Error('not loaded in this test');
      },
    });
    for (const to of ['ap@example.com, boss@example.com', 'Boss <boss@example.com>', 'ap@example.com\r\nbcc: boss@example.com', 'root', '"a b"@example.com']) {
      assert.deepEqual(await sender.send(message({ to })), { kind: 'failed', error: 'recipient_invalid', status: null }, to);
    }
    assert.equal(loads, 0);
    // A load that fails is this replica's fault, said so, and tried again by the next send.
    assert.deepEqual(await sender.send(message()), { kind: 'retry', error: 'smtp_unavailable', status: null, local: true });
    assert.deepEqual(await sender.send(message()), { kind: 'retry', error: 'smtp_unavailable', status: null, local: true });
    assert.equal(loads, 2);
    await sender.close();
    assert.deepEqual(await sender.send(message()), { kind: 'retry', error: 'aborted', status: null });
    assert.equal(loads, 2, 'a closed sender loads nothing');
  });

  it('gives up on a send that outlives its limit, or its caller\'s', async () => {
    // A send's own limit holds no process open (a real one has its socket), so the test does.
    const awake = setInterval(() => undefined, 1_000);
    try {
      let closes = 0;
      const transport: MailTransport = { sendMail: () => new Promise(() => undefined), close: () => (closes += 1, undefined) };
      const mailer: Mailer = { createTransport: () => transport };
      const sender = createEmailSender({ smtp: SMTP, maxConnections: 1, ehloName: 'example.test', timeouts: { sendMs: 150 }, loadMailer: async () => mailer });
      assert.deepEqual(await sender.send(message()), { kind: 'retry', error: 'timeout', status: null });
      const caller = new AbortController();
      const pending = createEmailSender({ smtp: SMTP, maxConnections: 1, ehloName: 'example.test', loadMailer: async () => mailer }).send(message({ signal: caller.signal }));
      setTimeout(() => caller.abort(), 50);
      assert.deepEqual(await pending, { kind: 'retry', error: 'aborted', status: null });
      await sender.close();
      assert.equal(closes, 1, 'closing closes the pool');
    } finally {
      clearInterval(awake);
    }
  });
});

describe('email: what waits for a connection', () => {
  it('hands nodemailer no more messages than its pool has connections, and never one whose time ran out waiting', { tags: 'manual' }, async () => {
    const awake = setInterval(() => undefined, 1_000);
    try {
      const handed: string[] = [];
      const settle: (() => void)[] = [];
      let open = 0;
      let most = 0;
      const transport: MailTransport = {
        sendMail: (mail) => {
          handed.push(String((mail.to as { address: string }).address));
          open += 1;
          most = Math.max(most, open);
          return new Promise((resolve) => settle.push(() => {
            open -= 1;
            resolve({});
          }));
        },
        close: () => undefined,
      };
      const sender = createEmailSender({ smtp: SMTP, maxConnections: 2, ehloName: 'example.test', timeouts: { sendMs: 300 }, loadMailer: async () => ({ createTransport: () => transport }) });
      const sends = ['a@example.com', 'b@example.com', 'c@example.com'].map((to) => sender.send(message({ to })));
      const results = await Promise.all(sends);
      // Two were handed over and outlived their limit; the third never got a connection.
      assert.deepEqual(handed, ['a@example.com', 'b@example.com']);
      assert.deepEqual(results, [
        { kind: 'retry', error: 'timeout', status: null },
        { kind: 'retry', error: 'timeout', status: null },
        { kind: 'retry', error: 'timeout', status: null, local: true },
      ]);
      // A message cut off still holds its connection until nodemailer settles it.
      const next = sender.send(message({ to: 'd@example.com' }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(handed, ['a@example.com', 'b@example.com'], 'nothing queues behind the two in flight');
      settle.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(handed, ['a@example.com', 'b@example.com', 'd@example.com'], 'the slot passes on once one settles');
      settle.shift()!();
      settle.shift()!();
      assert.deepEqual(await next, { kind: 'sent', status: null });
      assert.equal(most, 2);
    } finally {
      clearInterval(awake);
    }
  });
});


describe('email: what a server\'s answer means', () => {
  it('classifies by code and reply code, never by text', () => {
    const fault = (fields: Record<string, unknown>) => Object.assign(new Error(`server said: ${SMTP_PASSWORD} ap@example.com`), fields);
    assert.deepEqual(smtpErrorResult(fault({ code: 'EAUTH', responseCode: 535 })), { kind: 'retry', error: 'smtp_auth', status: 535 });
    assert.deepEqual(smtpErrorResult(fault({ code: 'EAUTH' })), { kind: 'retry', error: 'smtp_auth', status: null });
    assert.deepEqual(smtpErrorResult(fault({ code: 'EENVELOPE', responseCode: 550 })), { kind: 'failed', error: 'smtp_rejected', status: 550 });
    assert.deepEqual(smtpErrorResult(fault({ code: 'EMESSAGE', responseCode: 552 })), { kind: 'failed', error: 'smtp_rejected', status: 552 });
    assert.deepEqual(smtpErrorResult(fault({ code: 'EENVELOPE', responseCode: 451 })), { kind: 'retry', error: 'smtp_unavailable', status: 451 });
    assert.deepEqual(smtpErrorResult(fault({ code: 'EENVELOPE' })), { kind: 'failed', error: 'smtp_rejected', status: null });
    for (const code of ['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'EDNS', 'ETLS', 'EPROTOCOL']) {
      assert.deepEqual(smtpErrorResult(fault({ code })), { kind: 'retry', error: 'smtp_unavailable', status: null }, code);
    }
    assert.deepEqual(smtpErrorResult(fault({ code: 'EPROTOCOL', responseCode: 4242 })), { kind: 'retry', error: 'smtp_unavailable', status: null }, 'a reply code out of range is not one');
    assert.deepEqual(smtpErrorResult('a string'), { kind: 'retry', error: 'smtp_unavailable', status: null });
  });
});

describe('email: a conversation with a mail server', () => {
  let server: StubSmtp;
  const senders: EmailSender[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  before(async () => {
    process.on('unhandledRejection', onUnhandled);
    server = await startStubSmtp({
      credentials: { user: SMTP_USER, pass: SMTP_PASSWORD },
      rcpt: (address) => (address.startsWith('gone') ? `550 5.1.1 ${address} unknown here` : address.startsWith('busy') ? `450 4.2.1 ${address} try later` : '250 2.1.5 ok'),
    });
  });
  after(async () => {
    await Promise.all(senders.map((sender) => sender.close()));
    await server.close();
    process.off('unhandledRejection', onUnhandled);
  });

  function sender(auth: SmtpConfig['auth'], port = server.port, timeouts = {}): EmailSender {
    // Plain SMTP with credentials is allowed to a loopback host only.
    const made = createEmailSender({ smtp: { ...SMTP, host: '127.0.0.1', port, tls: 'none', auth }, maxConnections: 2, ehloName: 'gateway.example.com', timeouts });
    senders.push(made);
    return made;
  }

  it('sends one message per recipient, greeting with the configured name', async () => {
    const send = sender({ user: SMTP_USER, password: SMTP_PASSWORD });
    const before = server.messages.length;
    assert.deepEqual(await send.send(message()), { kind: 'sent', status: null });
    const [seen] = server.messages.slice(before);
    assert.ok(seen !== undefined);
    assert.equal(seen.ehlo, 'gateway.example.com');
    assert.equal(seen.from, 'alerts@example.test');
    assert.deepEqual(seen.to, ['ap@example.com']);
    assert.match(seen.data, /^Message-ID: <dlv_01J9ZX0000000000000000DV01@example\.test>$/mu);
    assert.match(seen.data, /^Auto-Submitted: auto-generated$/mu);
    assert.match(seen.data, /^To: ap@example\.com$/mu);
    assert.match(seen.data, /^From: Spend Alerts <alerts@example\.test>$/mu);
    assert.doesNotMatch(seen.data, /^(Cc|Bcc):/imu);
  });

  it('reports refused credentials, a refused recipient and a busy one by code, repeating nothing the server said', async () => {
    const wrong = sender({ user: SMTP_USER, password: 'not-the-password' });
    const refused = await wrong.send(message());
    assert.deepEqual(refused, { kind: 'retry', error: 'smtp_auth', status: 535 });
    assert.ok(server.transcript.some((line) => line.startsWith('AUTH')), 'credentials were offered');

    const right = sender({ user: SMTP_USER, password: SMTP_PASSWORD });
    const gone = await right.send(message({ to: 'gone@example.com' }));
    assert.deepEqual(gone, { kind: 'failed', error: 'smtp_rejected', status: 550 });
    const busy = await right.send(message({ to: 'busy@example.com' }));
    assert.deepEqual(busy, { kind: 'retry', error: 'smtp_unavailable', status: 450 });
    for (const result of [refused, gone, busy]) {
      const text = JSON.stringify(result);
      for (const secret of [SMTP_PASSWORD, 'not-the-password', SMTP_USER, 'example.com']) assert.equal(text.includes(secret), false, `${text} holds ${secret}`);
    }
  });


});
