// Add to Slack's code exchange, through undici's MockAgent with every real
// connection refused: one POST to slack.com's oauth.v2.access with the app's
// credentials only in the Authorization header and the code and Redirect URL
// in the body; Slack's reply read within its cap, keeping only the webhook,
// its Slack channel, the app's id and the Slack workspace's name, and never
// the bot token; every failure a reason from the dashboard's list, said to
// the operator without a value; and nothing ending an exchange but its own
// time limit and `close()`. And the link to Slack, the name a channel takes
// from its Slack channel, and what it keeps of where the webhook posts.

import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import { MockAgent } from 'undici';
import { SLACK_INSTALL_FAILURE_REASONS } from '@tokedex/gateway-dashboard/alert-slack-install-codes';
import { ALERT_CHANNEL_NAME_MAX, parseSlackWebhookMeta } from '../../limits/entities.js';
import { slackHookUrl, slackJsonReply, slackOauthAccess, startSlackApiMock, type SlackMock } from './alerts.fixtures.js';
import { SLACK_USER_AGENT } from './slack.js';
import {
  SLACK_API_HOST,
  SlackExchangeError,
  createSlackApiClient,
  slackChannelAlertName,
  slackWebhookMeta,
  type SlackApiClient,
  type SlackApiClientOptions,
  type SlackExchange,
} from './slack-api.js';

const HOOK_SECRET = 'canaryExchangeHookSecret';
const HOOK_URL = slackHookUrl(HOOK_SECRET);
const BOT_TOKEN = 'xoxb-0000-canaryExchangeBotToken';
const INPUT: SlackExchange = {
  clientId: '1234567890.9876543210',
  clientSecret: 'canaryClientSecret0123456789abcdef',
  code: '1234567890.9876543210.canaryCodeValue',
  redirectUri: 'https://gw.example.com/alerts/slack/',
};
const MANAGE_URL = 'https://api.slack.com/apps/A0CANARYAPP/incoming-webhooks';

/** Every value an exchange carries or Slack answers with that must never reach a warning. */
const NEVER_WARNED = [INPUT.clientSecret, INPUT.code, INPUT.redirectUri, HOOK_SECRET, 'B0000CANARY', 'xoxb', 'canary.slack.com', 'U0CANARY', 'Unexpected', 'position'];

/** Slack's reply to a code exchange, with `change` applied to a copy. */
function reply(change: (body: Record<string, unknown>, hook: Record<string, unknown>) => void = () => undefined): ReturnType<typeof slackJsonReply> {
  const body = slackOauthAccess(HOOK_URL, BOT_TOKEN);
  const hook = { ...(body['incoming_webhook'] as Record<string, unknown>) };
  body['incoming_webhook'] = hook;
  change(body, hook);
  return slackJsonReply(body);
}

describe('Add to Slack\'s code exchange', () => {
  let slack: SlackMock;
  const warnings: string[] = [];
  const clients: SlackApiClient[] = [];
  const client = (options: Partial<SlackApiClientOptions> = {}): SlackApiClient => {
    const made = createSlackApiClient({ dispatcher: slack.dispatcher, warn: (message) => warnings.push(message), ...options });
    clients.push(made);
    return made;
  };
  const answering = async <T>(answer: SlackMock['respond'], run: () => Promise<T>): Promise<T> => {
    const before = slack.respond;
    slack.respond = answer;
    try {
      return await run();
    } finally {
      slack.respond = before;
    }
  };
  /** The exchange's failure, and the one line it told the operator. */
  const failure = async (answer: SlackMock['respond'], made = client()): Promise<{ error: SlackExchangeError; warning: string }> => {
    const warned = warnings.length;
    const error = await answering(answer, () => made.exchange(INPUT).then(
      () => assert.fail('the exchange succeeded'),
      (caught: unknown) => caught,
    ));
    assert.ok(error instanceof SlackExchangeError, String(error));
    assert.ok((SLACK_INSTALL_FAILURE_REASONS as readonly string[]).includes(error.reason));
    const told = warnings.slice(warned);
    assert.equal(told.length, 1, `told the operator ${told.length} lines`);
    return { error, warning: told[0]! };
  };

  before(() => {
    slack = startSlackApiMock();
    slack.respond = () => reply();
  });
  after(async () => {
    await Promise.all(clients.map((made) => made.close()));
    await slack.close();
    for (const line of warnings) {
      for (const value of NEVER_WARNED) assert.equal(line.includes(value), false, `"${line}" says ${value}`);
    }
  });

  it('posts the code and the Redirect URL to slack.com\'s oauth.v2.access, the credentials only as Basic', async () => {
    const before = slack.received.length;
    await client().exchange(INPUT);
    const sent = slack.received.slice(before);
    assert.equal(sent.length, 1);
    const [seen] = sent;
    assert.deepEqual([seen!.method, seen!.origin, seen!.path], ['POST', `https://${SLACK_API_HOST}`, '/api/oauth.v2.access']);
    assert.equal(seen!.headers['authorization'], `Basic ${Buffer.from(`${INPUT.clientId}:${INPUT.clientSecret}`).toString('base64')}`);
    assert.equal(seen!.headers['content-type'], 'application/x-www-form-urlencoded');
    assert.equal(seen!.headers['accept'], 'application/json');
    assert.equal(seen!.headers['user-agent'], SLACK_USER_AGENT);
    assert.deepEqual([...new URLSearchParams(seen!.body)], [['code', INPUT.code], ['redirect_uri', INPUT.redirectUri]]);
    assert.equal(seen!.body.includes(INPUT.clientSecret), false, 'the secret is never in the body');
  });


  it('keeps the webhook, its Slack channel, the app\'s id and the Slack workspace\'s name, and nothing else Slack answered with', async () => {
    const warned = warnings.length;
    const result = await client().exchange(INPUT);
    assert.deepEqual(result, { appId: 'A0CANARYAPP', teamName: 'Canary Team', webhook: { url: HOOK_URL, channel: '#alerts', channelId: 'C0CANARY' } });
    const shown = inspect(result, { depth: null });
    for (const value of [BOT_TOKEN, 'xoxb', 'U0CANARY', 'canary.slack.com', 'incoming-webhook']) assert.equal(shown.includes(value), false, value);
    assert.equal(warnings.length, warned, 'a success tells the operator nothing');
  });

  it('keeps an app id or a Slack workspace name only in the shape Slack gives them, and never fails for one', async () => {
    const result = (change: Parameters<typeof reply>[0]) => answering(() => reply(change), () => client().exchange(INPUT));
    for (const appId of [undefined, null, 42, 'B0CANARY', 'a0canary', 'A', `A${'B'.repeat(32)}`]) {
      assert.equal((await result((body) => { body['app_id'] = appId; })).appId, null, String(appId));
    }
    for (const team of [undefined, null, 'Canary Team', { id: 'T0000CANARY' }, { name: '' }, { name: '   ' }, { name: 'Canary‮Team' }, { name: 'Canary\nTeam' }, { name: 'x'.repeat(101) }]) {
      assert.equal((await result((body) => { body['team'] = team; })).teamName, null, JSON.stringify(team));
    }
    assert.equal((await result((body) => { body['team'] = { name: '  Canary Team  ' }; })).teamName, 'Canary Team');
    assert.equal((await result((body) => { body['team'] = { name: 'x'.repeat(100) }; })).teamName, 'x'.repeat(100));
    for (const channelId of ['C0CANARY', 'G0CANARY', 'D0CANARY']) {
      assert.equal((await result((_, hook) => { hook['channel_id'] = channelId; })).webhook.channelId, channelId);
    }
  });

  it('refuses a returned webhook it could not keep as an unusable reply, saying where to remove it in Slack', async () => {
    const refusals: Parameters<typeof reply>[0][] = [
      (_, hook) => { hook['url'] = `${HOOK_URL}?x=1`; },
      (_, hook) => { hook['url'] = slackHookUrl(HOOK_SECRET, 'hooks.slack-gov.com'); },
      (_, hook) => { hook['url'] = HOOK_URL.replace('hooks.slack.com', 'hooks.example.com'); },
      (_, hook) => { hook['url'] = 'not a URL'; },
      (_, hook) => { delete hook['channel']; },
      (_, hook) => { hook['channel'] = ['#alerts']; },
      (_, hook) => { delete hook['channel_id']; },
      (_, hook) => { hook['channel_id'] = 'X0CANARY'; },
      (_, hook) => { hook['channel_id'] = 'c0canary'; },
    ];
    for (const change of refusals) {
      const { error, warning } = await failure(() => reply(change));
      assert.deepEqual([error.reason, error.slackError, error.manageUrl], ['malformed_reply', null, MANAGE_URL], warning);
      assert.match(warning, /^\[tokedex\] spend alerts: Slack's reply to an Add to Slack code exchange could not be used \(incoming_webhook\.\w+ .+\); the webhook Slack made is left in its app$/u);
    }
    const { error } = await failure(() => reply((body, hook) => { delete body['app_id']; hook['channel_id'] = 'bad'; }));
    assert.equal(error.manageUrl, 'https://api.slack.com/apps', 'with no app id, Slack\'s list of apps');
    assert.equal(inspect(error).includes(HOOK_SECRET), false);
  });

  it('names each refusal Slack gives by its reason, keeping Slack\'s code only in Slack\'s shape', async () => {
    const reasons: readonly (readonly [string, string])[] = [
      ['invalid_code', 'code_rejected'], ['code_already_used', 'code_rejected'], ['code_expired', 'code_rejected'],
      ['bad_redirect_uri', 'redirect_mismatch'], ['oauth_authorization_url_mismatch', 'redirect_mismatch'],
      ['invalid_client_id', 'credentials_rejected'], ['bad_client_secret', 'credentials_rejected'], ['invalid_client', 'credentials_rejected'],
      ['invalid_team_for_non_distributed_app', 'wrong_workspace'],
      ['ratelimited', 'refused'], ['access_denied', 'refused'], ['constructor', 'refused'], ['__proto__', 'refused'],
    ];
    for (const [slackError, reason] of reasons) {
      const { error, warning } = await failure(() => slackJsonReply({ ok: false, error: slackError }));
      assert.deepEqual([error.reason, error.slackError, error.manageUrl], [reason, slackError, null], slackError);
      assert.equal(warning, `[tokedex] spend alerts: Slack refused an Add to Slack code exchange (slack: ${slackError})`);
    }
    for (const body of [{ ok: false }, { ok: false, error: 'Bad Code' }, { ok: false, error: `x${HOOK_SECRET}`.repeat(4) }, { ok: 'true', error: 42 }]) {
      const { error, warning } = await failure(() => slackJsonReply(body));
      assert.deepEqual([error.reason, error.slackError], ['refused', null], JSON.stringify(body));
      assert.match(warning, /\(no error code of Slack's shape\)$/u);
    }
  });



  it('reads a throttle, a server error or no answer as unreachable, other refusals as refused, and asks once', async () => {
    for (const status of [429, 500, 502, 503]) {
      const before = slack.received.length;
      const { error, warning } = await failure(() => slackJsonReply({ ok: false, error: 'ratelimited' }, status));
      assert.deepEqual([error.reason, error.slackError], ['unreachable', null], String(status));
      assert.match(warning, new RegExp(`could not be reached for an Add to Slack code exchange \\(HTTP ${status}\\)$`, 'u'));
      assert.equal(slack.received.length, before + 1, 'a code is single-use, so never asked again');
    }
    for (const status of [400, 401, 403, 404]) {
      const { error, warning } = await failure(() => slackJsonReply({ ok: false, error: 'invalid_code' }, status));
      assert.deepEqual([error.reason, error.slackError], ['refused', null], String(status));
      assert.match(warning, new RegExp(`\\(HTTP ${status}\\)$`, 'u'));
    }
  });

  it('names a failure to reach slack.com by its code, and reads the pool\'s own size cap as an oversize reply', async () => {
    const nowhere = new MockAgent();
    nowhere.disableNetConnect();
    const failing = new MockAgent();
    failing.disableNetConnect();
    const coded = (code: string) => Object.assign(new Error(`${code} at ${SLACK_API_HOST} with ${INPUT.code}`), { code });
    const pool = failing.get(`https://${SLACK_API_HOST}`);
    for (const code of ['ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED', 'ECONNRESET', 'UND_ERR_RES_EXCEEDED_MAX_SIZE']) {
      pool.intercept({ path: '/api/oauth.v2.access', method: 'POST' }).replyWithError(coded(code));
    }
    try {
      const unmocked = await failure(slack.respond, client({ dispatcher: nowhere }));
      assert.deepEqual([unmocked.error.reason, unmocked.warning.endsWith('(connect)')], ['unreachable', true], unmocked.warning);
      for (const [reason, why] of [['unreachable', 'dns'], ['unreachable', 'timeout'], ['unreachable', 'tls'], ['unreachable', 'connect'], ['malformed_reply', 'larger than 65536 bytes']]) {
        const { error, warning } = await failure(slack.respond, client({ dispatcher: failing }));
        assert.equal(error.reason, reason, warning);
        assert.ok(warning.endsWith(`(${why})`), warning);
      }
    } finally {
      await nowhere.close();
      await failing.close();
    }
  });



  it('takes no caller\'s signal: only close() ends an exchange in flight, and none starts after it', async () => {
    const made = client();
    const caller = new AbortController();
    await answering(() => 'hang', async () => {
      // @ts-expect-error an exchange takes no signal, so a browser that goes away cannot end one Slack may have made a webhook for
      const pending = made.exchange({ ...INPUT, signal: caller.signal }).then(() => assert.fail('the exchange succeeded'), (error: unknown) => error);
      let settled = false;
      void pending.then(() => { settled = true; });
      caller.abort();
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(settled, false, 'the caller\'s abort ended nothing');
      await made.close();
      const error = await pending;
      assert.ok(error instanceof SlackExchangeError);
      assert.equal(error.reason, 'unreachable');
      assert.match(error.message, /\(aborted\)$/u);
    });
    const before = slack.received.length;
    const { error, warning } = await failure(slack.respond, made);
    assert.equal(error.reason, 'unreachable');
    assert.ok(warning.endsWith('(aborted)'), warning);
    assert.equal(slack.received.length, before, 'nothing is sent once closed');
  });
});

describe('Add to Slack\'s link and names', () => {

  it('names a channel after its Slack channel, cut to fit, or after the channel id when that is no name', () => {
    assert.equal(slackChannelAlertName('#finance-alerts', 'C0CANARY'), 'finance-alerts');
    assert.equal(slackChannelAlertName('finance alerts', 'C0CANARY'), 'finance alerts');
    assert.equal(slackChannelAlertName('##twice', 'C0CANARY'), '#twice', 'one # only');
    assert.equal(slackChannelAlertName(' #ops ', 'C0CANARY'), 'ops');
    const long = 'a'.repeat(ALERT_CHANNEL_NAME_MAX);
    assert.equal(slackChannelAlertName(`#${long}`, 'C0CANARY'), long);
    assert.equal(slackChannelAlertName(`#${long}b`, 'C0CANARY'), long);
    assert.equal(slackChannelAlertName(`#${'a'.repeat(ALERT_CHANNEL_NAME_MAX - 1)} b`, 'C0CANARY'), 'a'.repeat(ALERT_CHANNEL_NAME_MAX - 1), 'no space left at the cut');
    assert.equal(slackChannelAlertName(`#${'é'.repeat(ALERT_CHANNEL_NAME_MAX + 5)}`, 'C0CANARY'), 'é'.repeat(ALERT_CHANNEL_NAME_MAX));
    for (const channel of ['#', '', '   ', '#fin​ance', '#fin\nance', 'ops‮']) assert.equal(slackChannelAlertName(channel, 'C0CANARY'), 'Slack C0CANARY', JSON.stringify(channel));
  });

  it('keeps the app and the Redirect URL an exchange went through, the Slack channel and the Slack workspace it named, in the shape the model reads, and nothing of the URL', () => {
    const result = { appId: 'A0CANARYAPP', teamName: 'Canary Team', webhook: { url: HOOK_URL, channel: '#finance-alerts', channelId: 'C0CANARY' } };
    const meta = slackWebhookMeta(result, INPUT);
    assert.deepEqual(meta, { via: 'add_to_slack', clientId: INPUT.clientId, redirectUrl: INPUT.redirectUri, appId: 'A0CANARYAPP', channelId: 'C0CANARY', channelName: 'finance-alerts', teamName: 'Canary Team' });
    assert.deepEqual(parseSlackWebhookMeta(JSON.parse(JSON.stringify(meta))), meta);
    // A Slack channel's name that is no name is shown by its id.
    const unnamed = slackWebhookMeta({ appId: null, teamName: null, webhook: { ...result.webhook, channel: '#fin\u200bance' } }, INPUT);
    assert.deepEqual([unnamed.channelName, unnamed.appId, unnamed.teamName], ['C0CANARY', null, null]);
    assert.deepEqual(parseSlackWebhookMeta(JSON.parse(JSON.stringify(unnamed))), unnamed);
  });
});
