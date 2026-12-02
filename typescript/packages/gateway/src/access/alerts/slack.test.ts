// Where a Slack channel may point, judged when it is written: an incoming
// webhook URL exactly as Slack issues it, on Slack's own hosts, and nothing
// else. A refusal names the rule, never the URL, which is the credential.
//
// And the send, through undici's MockAgent with every real connection
// refused: one POST of the message as JSON to the URL as written, never
// following a redirect, never reading what comes back, giving up on Slack
// when it does not answer, and naming each way of failing by its code.

import assert from 'node:assert/strict';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import { AccessApiError } from '../contract/index.js';
import { slackHookUrl, slackMessageOf, startSlackMock, type SlackMock } from './alerts.fixtures.js';
import { testSlackMessage } from './payload.js';
import {
  SLACK_USER_AGENT,
  SLACK_WEBHOOK_URL_MAX,
  createSlackSender,
  parseSlackWebhookUrl,
  retryAfterMs,
  slackStatusResult,
  type SlackPost,
  type SlackSender,
} from './slack.js';

const TOKEN = 'canaryHookToken5be2';
const URL_VALUE = slackHookUrl(TOKEN);

function refused(raw: unknown, why?: RegExp): void {
  assert.throws(() => parseSlackWebhookUrl(raw), (error: unknown) => {
    assert.ok(error instanceof AccessApiError, String(error));
    assert.equal(error.code, 'validation_failed');
    assert.equal(error.details.param, 'url');
    assert.equal(error.message.includes(TOKEN), false, `"${error.message}" repeats the URL`);
    if (why !== undefined) assert.match(error.message, why);
    return true;
  }, String(raw));
}

describe('Slack destinations', () => {

  it('refuses every other host, scheme and authority', () => {
    refused(URL_VALUE.replace('https:', 'http:'), /must use https/);
    refused(URL_VALUE.replace('https:', 'ftp:'), /must use https/);
    for (const host of ['hooks.slack.com.evil.example', 'slack.com', 'hooks.example.com', 'hooks.slack.com.', '127.0.0.1', '[::1]']) {
      refused(URL_VALUE.replace('hooks.slack.com', host), /hooks\.slack\.com or hooks\.slack-gov\.com/);
    }
    refused(URL_VALUE.replace('https://', `https://user:${TOKEN}@`), /user name or password/);
    refused(URL_VALUE.replace('hooks.slack.com', 'hooks.slack.com:443'), /port/);
    refused(URL_VALUE.replace('hooks.slack.com', 'hooks.slack.com:8443'), /port/);
  });

  it('refuses a query, a fragment, or a path that is not Slack\'s', () => {
    refused(`${URL_VALUE}?token=${TOKEN}`, /query/);
    refused(`${URL_VALUE}?`, /query/);
    refused(`${URL_VALUE}#${TOKEN}`, /fragment/);
    for (const url of [
      `https://hooks.slack.com/services/T0000/B0000`,
      `https://hooks.slack.com/services/T0000/B0000/${TOKEN}/more`,
      `https://hooks.slack.com/workflows/T0000/B0000/${TOKEN}`,
      `https://hooks.slack.com/services/T0000/B0000/${TOKEN}-x`,
      `https://hooks.slack.com/services/T0000/B0000/${TOKEN}/`,
      `https://hooks.slack.com/services/T0000/x/../B0000/${TOKEN}`,
      `https://hooks.slack.com/services\\T0000/B0000/${TOKEN}`,
      `https://hooks.slack.com/services/T0000/B0000/%41${TOKEN}`,
      `HTTPS://HOOKS.SLACK.COM/services/T0000/B0000/${TOKEN}`,
    ]) {
      refused(url, /as Slack gives it/);
    }
  });

  it('refuses what is not a short printable URL at all', () => {
    refused(`hooks.slack.com/services/T0000/B0000/${TOKEN}`, /absolute URL/);
    refused(`${URL_VALUE} x`);
    refused(`${URL_VALUE}\n`);
    refused(`${URL_VALUE}${'a'.repeat(SLACK_WEBHOOK_URL_MAX)}`);
    refused('');
    refused(42);
    refused(null);
  });
});

describe('Slack replies', () => {
  it('counts a 2xx as sent, a removed webhook or archived channel as gone, a redirect or other client error as final, and a throttle or a server error as worth retrying', () => {
    const now = Date.UTC(2026, 9, 14, 12);
    assert.deepEqual(slackStatusResult(200, null, now), { kind: 'sent', status: 200 });
    assert.deepEqual(slackStatusResult(204, null, now), { kind: 'sent', status: 204 });
    for (const status of [301, 302, 307, 308]) assert.deepEqual(slackStatusResult(status, null, now), { kind: 'failed', error: 'redirect_refused', status });
    for (const status of [404, 410]) assert.deepEqual(slackStatusResult(status, null, now), { kind: 'failed', error: 'http_gone', status });
    for (const status of [400, 401, 403, 413, 422]) assert.deepEqual(slackStatusResult(status, null, now), { kind: 'failed', error: 'http_rejected', status });
    assert.deepEqual(slackStatusResult(429, '120', now), { kind: 'retry', error: 'http_throttled', status: 429, retryAfterMs: 120_000 });
    for (const status of [408, 425, 500, 502, 503, 504]) assert.deepEqual(slackStatusResult(status, null, now), { kind: 'retry', error: 'http_unavailable', status });
    assert.deepEqual(slackStatusResult(503, new Date(now + 90_000).toUTCString(), now), { kind: 'retry', error: 'http_unavailable', status: 503, retryAfterMs: 90_000 });
  });

  it('reads Retry-After as seconds or a date, within a day, and ignores what it cannot read', () => {
    const now = Date.UTC(2026, 9, 14, 12);
    assert.equal(retryAfterMs(null, now), undefined);
    assert.equal(retryAfterMs(' 30 ', now), 30_000);
    assert.equal(retryAfterMs('0', now), 0);
    assert.equal(retryAfterMs('99999999', now), 86_400_000);
    assert.equal(retryAfterMs(new Date(now - 5_000).toUTCString(), now), 0);
    assert.equal(retryAfterMs('soon', now), undefined);
    assert.equal(retryAfterMs('-5', now), undefined);
  });

});

describe('Slack sends', () => {
  let slack: SlackMock;
  const senders: SlackSender[] = [];
  const sender = (options: Parameters<typeof createSlackSender>[0] = {}): SlackSender => {
    const made = createSlackSender({ dispatcher: slack.dispatcher, ...options });
    senders.push(made);
    return made;
  };
  const message = testSlackMessage({ channelName: 'Ops', gatewayOrigin: null });
  const post = (overrides: Partial<SlackPost> = {}): SlackPost => ({ url: URL_VALUE, message, ...overrides });
  const answering = async <T>(reply: SlackMock['respond'], run: () => Promise<T>): Promise<T> => {
    slack.respond = reply;
    try {
      return await run();
    } finally {
      slack.respond = () => ({ status: 200, body: 'ok' });
    }
  };

  before(() => {
    slack = startSlackMock();
  });
  after(async () => {
    await Promise.all(senders.map((made) => made.close()));
    await slack.close();
  });

  it('posts the message as JSON to the URL as written, saying only what it is', async () => {
    const before = slack.received.length;
    assert.deepEqual(await sender().send(post()), { kind: 'sent', status: 200 });
    const [seen] = slack.received.slice(before);
    assert.ok(seen !== undefined);
    assert.deepEqual([seen.method, seen.origin, seen.path], ['POST', 'https://hooks.slack.com', `/services/T0000CANARY/B0000CANARY/${TOKEN}`]);
    assert.equal(seen.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(SLACK_USER_AGENT, 'tokedex-gateway');
    assert.equal(seen.headers['user-agent'], SLACK_USER_AGENT, 'no version is told');
    assert.equal(seen.headers['authorization'], undefined);
    assert.deepEqual(slackMessageOf(seen), message);
  });

  it('refuses, before anything is sent, a URL that no longer passes', async () => {
    const before = slack.received.length;
    for (const url of [`${URL_VALUE}?again=1`, URL_VALUE.replace('hooks.slack.com', 'hooks.example.com'), 'not a url']) {
      assert.deepEqual(await sender().send(post({ url })), { kind: 'failed', error: 'destination_refused', status: null }, url);
    }
    assert.equal(slack.received.length, before);
  });




  it('ends what is in flight when closed, and sends nothing after', async () => {
    const send = createSlackSender({ dispatcher: slack.dispatcher });
    await answering(() => 'hang', async () => {
      const pending = send.send(post());
      await new Promise((resolve) => setTimeout(resolve, 100));
      await send.close();
      assert.deepEqual(await pending, { kind: 'retry', error: 'aborted', status: null });
    });
    const before = slack.received.length;
    assert.deepEqual(await send.send(post()), { kind: 'retry', error: 'aborted', status: null });
    assert.equal(slack.received.length, before);
  });
});
