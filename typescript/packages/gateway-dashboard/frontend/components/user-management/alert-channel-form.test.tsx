// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { RequestSpec } from '../../../src/client.js';
import {
  channelDraft,
  drawerSlackSetup,
  parseAlertChannel,
  parseAlertSettings,
  slackAppBody,
  type AlertChannelDraft,
  type SlackInstallNotice,
  type SlackSetupState,
} from '../../../src/user-management/alerts.js';
import type { AlertChannelKind, AlertChannelPersonView, AlertChannelTestView, AlertChannelView, AlertSettingsView, AlertSlackAppView } from '../../../src/user-management/shared-dto.js';
import { Gateway, HttpError, controlRefusal, type GatewayContext } from '../gateway.js';
import { ChannelCard, ChannelDrawerFooter, ChannelFields, DeliverySettingsCard, continueThroughSlackApp, inConnectionWords } from './alert-channel-form.js';
import {
  COLLABORATOR_WORDS,
  SLACK_APP_DISCONNECT_WORDS,
  SlackAppCard,
  SlackAppCredentials,
  SlackConnectFields,
  SlackConnectFooter,
  connectSlackApp,
  type SlackAppDraft,
  type SlackConnectOutcome,
} from './slack-app-card.js';

/** Slack's Create New App form, with a manifest that lists no Redirect URL, and one that does. */
const CREATE_WEBHOOK_APP = 'https://api.slack.com/apps?new_app=1&manifest_json=%7B%22webhook%22%3Atrue%7D';
const CREATE_APP = 'https://api.slack.com/apps?new_app=1&manifest_json=%7B%22oauth%22%3Atrue%7D';
const REDIRECT_URL = 'https://gw.example.com/alerts/slack/';

const SETTINGS = parseAlertSettings({
  object: 'alert_settings',
  email: { configured: true, server: 'smtp.example.com:587', tls: 'starttls', from: { name: 'Gateway', address: 'alerts@example.com' } },
  publicUrl: false,
  evaluation: { enabled: true, intervalMs: 15000 },
  delivery: { enabled: true, intervalMs: 5000 },
  limits: { channels: 10, people: 50, addresses: 20, workspaces: 50 },
  slack: { install: { available: false, reason: 'public_url_unset' }, redirectUrl: null, createAppUrl: null, createWebhookAppUrl: CREATE_WEBHOOK_APP, app: null },
});

const APP: AlertSlackAppView = {
  clientId: '1234567890.9876543210',
  redirectUrl: REDIRECT_URL,
  redirectCurrent: true,
  connectedBy: { kind: 'user', id: 'usr_1', displayName: 'Ada', current: true },
  updatedAt: '2026-10-17T12:00:00.000Z',
  seenAs: null,
};

/** The settings with Slack's part as an https gateway (or, with `https` false, an http one) answers it. */
function slackSettings(app: AlertSlackAppView | null, https = true): AlertSettingsView {
  const install: AlertSettingsView['slack']['install'] = !https ? { available: false, reason: 'public_url_not_https' } : app === null ? { available: false, reason: 'app_not_connected' } : { available: true };
  return { ...SETTINGS, publicUrl: true, slack: { install, redirectUrl: https ? REDIRECT_URL : null, createAppUrl: https ? CREATE_APP : null, createWebhookAppUrl: CREATE_WEBHOOK_APP, app } };
}

/**
 * Every state the Slack app card shows in, by name: an app connected, and,
 * only while Slack connections remain to reconnect, none on a page that
 * could connect one. `setup` is the page's `slackSetupState`.
 */
const SLACK_APP_STATES: readonly (readonly [string, AlertSettingsView, SlackSetupState])[] = [
  ['not connected, with Slack connections left', slackSettings(null), 'connect'],
  ['connected', slackSettings(APP), 'ready'],
  ['connected at another address', slackSettings({ ...APP, redirectUrl: 'https://old.example.com/alerts/slack/', redirectCurrent: false }), 'ready'],
  ['connected by someone who no longer administers alerts', slackSettings({ ...APP, connectedBy: { ...APP.connectedBy, current: false } }), 'ready'],
  ['connected, the public URL no longer https', slackSettings({ ...APP, redirectUrl: null }, false), 'no_https'],
  ['connected by the master key, before the public URL was https', slackSettings({ ...APP, redirectUrl: null, redirectCurrent: false, connectedBy: { kind: 'master_key', id: null, displayName: null, current: true } }), 'ready'],
  ['connected, a connection created through it', slackSettings({ ...APP, seenAs: { appId: 'A0CANARYAPP', teamName: 'Acme' } }), 'ready'],
  ['connected, a connection created through it whose Slack workspace Slack did not name', slackSettings({ ...APP, seenAs: { appId: null, teamName: null } }), 'ready'],
  ['connected, on a page away from the public URL', slackSettings(APP), 'elsewhere'],
];

/** The Slack app card's settings and setup for the state named. */
function slackAppState(name: string): readonly [AlertSettingsView, SlackSetupState] {
  const state = SLACK_APP_STATES.find(([each]) => each === name);
  assert.ok(state !== undefined, name);
  return [state[1], state[2]];
}

const GATEWAY = { request: async () => ({}) } as unknown as GatewayContext;

function card(settings: AlertSettingsView, setup: SlackSetupState): string {
  return renderToStaticMarkup(
    <Gateway.Provider value={GATEWAY}>
      <SlackAppCard settings={settings} setup={setup} onChanged={() => undefined} onConnect={() => undefined} onDisconnected={() => undefined} />
    </Gateway.Provider>,
  );
}

const NO_CREDENTIALS: SlackAppDraft = { clientId: '', clientSecret: '' };

/** Connecting a Slack app, as the Slack app card's drawer shows it, or, `grouped`, as a new Slack connection's drawer does. */
function connectFields(options: { readonly settings?: AlertSettingsView; readonly grouped?: boolean } = {}): string {
  return renderToStaticMarkup(<SlackConnectFields settings={options.settings ?? slackSettings(null)} draft={NO_CREDENTIALS} onDraft={() => undefined} grouped={options.grouped ?? false} />);
}

/** A value as React writes it into an attribute. */
function attribute(value: string): string {
  return value.replaceAll('&', '&amp;');
}

const SLACK = parseAlertChannel({
  id: 'ach_01J9ZX0000000000000000CH01',
  kind: 'slack',
  name: 'Ops in Slack',
  enabled: true,
  filter: { minThreshold: 75, workspaceIds: null, perKeyDefaults: false },
  email: null,
  destinationSetBy: { kind: 'user', id: 'usr_1', displayName: 'Ada', current: true },
});

const ADA: AlertChannelPersonView = { id: 'usr_1', displayName: 'Ada', email: 'ada@example.com', emailVerified: true, status: 'active' };
const BO: AlertChannelPersonView = { id: 'usr_2', displayName: 'Bo', email: 'bo@example.com', emailVerified: false, status: 'active' };

/** The words a reader sees: the markup without its tags. */
function text(html: string): string {
  return html.replace(/<[^>]+>/g, ' ');
}

function fields(channel: AlertChannelView | null, kind: AlertChannelKind, people: readonly AlertChannelPersonView[] | null = [ADA, BO], settings: AlertSettingsView = SETTINGS): string {
  return renderToStaticMarkup(
    <ChannelFields draft={channelDraft(kind, channel)} onChange={() => undefined} channel={channel} people={people} workspaces={[{ id: 'ws_1', name: 'Support' }]} settings={settings} />,
  );
}

/** A new Slack connection's fields on a page at `setup`, through the Slack app (`add_to_slack`) or a webhook URL (`paste`), with the Slack app's credentials as the drawer passes them. */
function slackFields(via: AlertChannelDraft['via'], setup: SlackSetupState = 'ready', settings: AlertSettingsView = slackSettings(APP)): string {
  return renderToStaticMarkup(
    <ChannelFields
      draft={channelDraft('slack', null, via)}
      onChange={() => undefined}
      channel={null}
      people={null}
      workspaces={[{ id: 'ws_1', name: 'Support' }]}
      settings={settings}
      slackSetup={setup}
      credentials={{ draft: NO_CREDENTIALS, onChange: () => undefined }}
    />,
  );
}

/** The radios a new Slack connection's drawer asks how it posts to Slack with: each one's name, and whether it is chosen or disabled. */
function methodRadios(html: string): readonly (readonly [name: string, checked: boolean, disabled: boolean, describedBy: string])[] {
  const names = new Map([...html.matchAll(/<strong id="([^"]+)">([^<]*)<\/strong>/g)].map(([, id, name]) => [id, name]));
  return [...html.matchAll(/<input type="radio"([^>]* name="[^"]*-via"[^>]*)\/>/g)].map(([, attributes = '']) => [
    names.get(/aria-labelledby="([^"]+)"/.exec(attributes)?.[1] ?? '') ?? '',
    attributes.includes('checked=""'),
    attributes.includes('disabled=""'),
    /aria-describedby="([^"]+)"/.exec(attributes)?.[1] ?? '',
  ]);
}

/** The text of the element with `id`, as a reader hears it described. */
function described(html: string, id: string): string {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const element = new RegExp(`<(\\w+)[^>]* id="${escaped}"[^>]*>(.*?)</\\1>`, 's').exec(html);
  return text(element?.[2] ?? '').replace(/\s+/g, ' ').trim();
}

/** A connection created through Add to Slack. */
const ADDED = parseAlertChannel({
  id: 'ach_01J9ZX0000000000000000CH02',
  kind: 'slack',
  name: 'Finance',
  enabled: true,
  filter: { minThreshold: 1, workspaceIds: null, perKeyDefaults: false },
  email: null,
  slack: { channelName: 'finance-alerts', teamName: 'Acme', manageUrl: 'https://api.slack.com/apps/A0CANARYAPP/incoming-webhooks', currentApp: true },
  destinationSetBy: { kind: 'user', id: 'usr_1', displayName: 'Ada', current: true },
});

function channelCard(channel: AlertChannelView, options: { readonly reconnect?: boolean; readonly highlighted?: boolean; readonly test?: AlertChannelTestView } = {}): string {
  return renderToStaticMarkup(
    <ChannelCard
      channel={channel}
      workspaceName={(id) => id}
      test={options.test}
      busy={false}
      canSend
      highlighted={options.highlighted ?? false}
      onTest={() => undefined}
      onEdit={() => undefined}
      {...(options.reconnect === true ? { onReconnect: () => undefined } : {})}
      onDelete={() => undefined}
    />,
  );
}

function buttons(html: string): readonly string[] {
  return [...html.matchAll(/<button [^>]*>([^<]*)<\/button>/g)].map(([, label]) => label ?? '');
}


describe('the email server card', () => {
  it('shows what the host configured, read-only, with nothing to edit', () => {
    const html = renderToStaticMarkup(<DeliverySettingsCard settings={SETTINGS} />);
    assert.match(html, /<h4 id="alert-email-server">Email server<\/h4>/, 'a card under the Settings heading');
    assert.match(html, /Configured on the gateway host \(TOKEDEX_SMTP_\*\)\. Read-only here\./);
    assert.match(html, /<dt>Server<\/dt><dd>smtp\.example\.com:587<\/dd>/);
    assert.match(html, /Gateway &lt;alerts@example\.com&gt;/);
    assert.doesNotMatch(html, /<(input|select|textarea|button)\b/);
    assert.match(html, /TOKEDEX_PUBLIC_URL is not set, so emails and Slack messages carry no link back to this dashboard\./);
  });

});

/** The password fields in some markup. */
function passwordInputs(html: string): readonly string[] {
  return [...html.matchAll(/<input [^>]*>/g)].map(([input]) => input).filter((input) => /type="password"/.test(input));
}

describe('the Slack form', () => {
  it('takes the webhook URL write-only, says in steps where Slack gives one, and offers no copy as curl', () => {
    const html = fields(null, 'slack');
    const inputs = passwordInputs(html);
    assert.equal(inputs.length, 1, 'the URL, and nothing else secret');
    assert.match(inputs[0] ?? '', /autoComplete="off"|autocomplete="off"/);
    assert.match(inputs[0] ?? '', /value=""/);
    assert.match(inputs[0] ?? '', /placeholder="https:\/\/hooks\.slack\.com\/services\/…"/);
    assert.match(text(html), /Slack webhook URL/);
    // Slack's Create New App form, filled in for an app with incoming webhooks and no Redirect URL, whatever the public URL.
    const steps = /<ol class="um-card-steps">(.*?)<\/ol>/su.exec(html)?.[1] ?? '';
    assert.deepEqual(
      [...steps.matchAll(/<li>(.*?)<\/li>/gsu)].map(([, item]) => text(item ?? '').replace(/\s+/g, ' ').trim()),
      [
        'Create a Slack app ↗ from a form Slack fills in for you: pick your Slack workspace, choose Create and Install, pick the Slack channel and Allow. An app you already have works too, once its Incoming Webhooks are on.',
        'In the app, open Incoming Webhooks and copy the webhook URL Slack added for that Slack channel.',
        'Paste it below.',
      ],
    );
    assert.ok(steps.includes(`<a class="doc-link" href="${attribute(CREATE_WEBHOOK_APP)}" target="_blank" rel="noopener noreferrer">Create a Slack app ↗</a>`), steps);
    assert.ok(html.indexOf('um-card-steps') < html.indexOf('Slack webhook URL'), 'the steps come before the field');
    assert.ok(fields(null, 'slack', [ADA, BO], slackSettings(null)).includes(`href="${attribute(CREATE_WEBHOOK_APP)}"`), 'never the app with a Redirect URL');
    assert.match(text(html), /Anyone holding the URL can post to that Slack channel, so it is never shown again\./);
    assert.match(text(html), /Slack does not say which Slack channel a webhook URL posts to, so the name is what tells connections apart: #finance-alerts, say\./);
    assert.doesNotMatch(text(fields(null, 'email')), /Slack/, 'an email connection says nothing of Slack');
    assert.doesNotMatch(html, /curl|bearer|signing|secret/i);
  });

  it('asks a new Slack connection how it posts to Slack, through the Slack app wherever the page can pick in Slack', () => {
    const APP_HINT = 'Pick the Slack channel in Slack. Once a Slack app is connected, each new connection is a click.';
    const WEBHOOK_HINT = 'Paste a webhook URL from a Slack app&#x27;s Incoming Webhooks. Works wherever this gateway runs.';
    for (const [setup, settings] of [['ready', slackSettings(APP)], ['connect', slackSettings(null)]] as const) {
      const html = slackFields('add_to_slack', setup, settings);
      assert.match(html, /<legend class="field-label">How it posts to Slack<\/legend>/, setup);
      const radios = methodRadios(html);
      assert.deepEqual(radios.map(([name, checked, disabled]) => [name, checked, disabled]), [['Slack app', true, false], ['Webhook URL', false, false]], setup);
      assert.equal(described(html, radios[0]![3]), APP_HINT, `${setup}: each radio is described by what it does, and named by its title alone`);
      assert.equal(described(html, radios[1]![3]), WEBHOOK_HINT, setup);
      assert.ok(html.indexOf('How it posts to Slack') < html.indexOf('>Name<'), `${setup}: asked first`);
      assert.deepEqual(methodRadios(slackFields('paste', setup, settings)).map(([name, checked, disabled]) => [name, checked, disabled]), [['Slack app', false, false], ['Webhook URL', true, false]], setup);
    }
    // No https public URL: the Slack app's way is disabled, saying why, and the webhook URL is the way.
    const https = 'Picking a Slack channel in Slack needs TOKEDEX_PUBLIC_URL to be an https URL that browsers use to reach this gateway. Until it is, create a Slack connection with a webhook URL.';
    const plain = fields(null, 'slack');
    const [app, webhook] = methodRadios(plain);
    assert.deepEqual([app?.slice(0, 3), webhook?.slice(0, 3)], [['Slack app', false, true], ['Webhook URL', true, false]]);
    const [hint, why] = (app?.[3] ?? '').split(' ');
    assert.equal(described(plain, hint!), APP_HINT);
    assert.equal(described(plain, why!), https, 'the reason describes the disabled radio');
    // A page away from the public URL: the same, with a link there in this tab, where the round trip finishes.
    const away = slackFields('paste', 'elsewhere');
    assert.deepEqual(methodRadios(away).map(([name, checked, disabled]) => [name, checked, disabled]), [['Slack app', false, true], ['Webhook URL', true, false]]);
    assert.match(away, /<p class="notice" id="[^"]+">To pick the Slack channel in Slack, open this page at <a class="doc-link" href="https:\/\/gw\.example\.com\/alerts\/\?tab=delivery">https:\/\/gw\.example\.com<\/a>\.<\/p>/);
    assert.doesNotMatch(away, /target="_blank"[^>]*>https:\/\/gw/);
    assert.ok(!text(away).includes(https));
    for (const setup of ['ready', 'connect'] as const) assert.doesNotMatch(text(slackFields('paste', setup)), /Picking a Slack channel in Slack needs|open this page at/, setup);
    // An edit keeps its way, and an email connection has none to choose.
    assert.deepEqual(methodRadios(renderToStaticMarkup(<ChannelFields draft={channelDraft('slack', SLACK)} onChange={() => undefined} channel={SLACK} people={null} workspaces={[]} settings={slackSettings(APP)} slackSetup="ready" />)), []);
    assert.doesNotMatch(fields(null, 'email'), /How it posts to Slack/);
    assert.doesNotMatch(plain, /link-button|instead/, 'no toggle to the other way');
  });

  it('starts an edit empty, keeping the URL the connection has, and shows nothing of it', () => {
    const html = fields(SLACK, 'slack');
    assert.match(passwordInputs(html)[0] ?? '', /placeholder="Leave empty to keep the current URL"/);
    // No steps that read as required: one line says where a new URL comes from.
    assert.doesNotMatch(html, /um-card-steps|Paste it below/);
    assert.equal(
      text(html).replace(/\s+/g, ' ').match(/The current URL is never shown\.[\s\S]*?for one\./)?.[0],
      'The current URL is never shown. To post somewhere else, paste a new webhook URL from a Slack app&#x27;s Incoming Webhooks, or create a Slack app ↗ for one.',
    );
    assert.ok(html.includes(`<a class="doc-link" href="${attribute(CREATE_WEBHOOK_APP)}" target="_blank" rel="noopener noreferrer">create a Slack app ↗</a>`), html);
    assert.match(text(html), /Slack does not say which Slack channel a webhook URL posts to/, 'a pasted connection is told apart by its name');
    assert.doesNotMatch(html, /hooks\.slack\.com\/services/, 'not even the placeholder of a new one');
    assert.doesNotMatch(html, /curl/i);
    assert.doesNotMatch(text(html), /Picking a Slack channel in Slack needs/, 'an edit keeps its webhook URL whatever the page');
    // One created through the Slack app says where it posts on its card, so its name needs no such hint.
    assert.doesNotMatch(text(fields(ADDED, 'slack')), /Slack does not say which Slack channel/);
  });

  it('through a connected Slack app, picks the Slack channel in Slack, the name optional, asking for nothing secret', () => {
    const html = slackFields('add_to_slack', 'ready', slackSettings(APP));
    assert.deepEqual(passwordInputs(html), [], 'no URL to paste, nor credentials');
    assert.match(text(html), /Leave empty to name it after the Slack channel you pick\./);
    assert.doesNotMatch(text(html), /Slack does not say which Slack channel/);
    assert.match(text(html), /Continue in Slack to pick the Slack channel; Slack sends you back here, and the connection is created\./);
    assert.match(text(html), /If your Slack workspace only lets its admins add apps, a Slack admin must allow this app first; then choose Create Slack connection again\./);
    assert.match(text(html), /Slack shows the webhook it makes to every collaborator on the Slack app\./);
    assert.doesNotMatch(html, /Connect a Slack app|Client ID|um-card-steps/, 'an app is connected, so there is nothing to connect first');
    assert.doesNotMatch(text(html), /Add to Slack/);
  });


});

describe('connecting a Slack app from its card', () => {
  it('takes the credentials alone, with the same steps and Redirect URL, and no way to choose', () => {
    const html = connectFields();
    assert.doesNotMatch(html, /<legend|<h4/, 'the drawer is titled Connect a Slack app');
    assert.ok(html.includes(`<a class="doc-link" href="${attribute(CREATE_APP)}" target="_blank" rel="noopener noreferrer">Create the Slack app ↗</a>`), html);
    assert.match(text(html), /Under Basic Information → App Credentials, copy the Client ID and Client Secret here\./);
    assert.equal(passwordInputs(html).length, 1, 'the Client Secret');
    assert.ok(new RegExp(`<code id="[^"]+">${REDIRECT_URL}</code>`).test(html));
    assert.ok(text(html).includes(COLLABORATOR_WORDS));
    assert.doesNotMatch(html, /type="radio"|Webhook URL|Slack webhook URL/);
    assert.doesNotMatch(html, /curl/i);
  });

});

describe('Continue in Slack with no Slack app connected yet', () => {
  const BODY = slackAppBody('1234567890.9876543210', 'placeholder-client-secret');
  const STEP_UP = new HttpError(403, 'confirm it is you: sign in again to continue', 'reauthentication_required');

  /** A gateway answering each request in turn with `answers` (an Error is thrown), recording what was sent. */
  function gateway(...answers: readonly unknown[]) {
    const sent: RequestSpec[] = [];
    const request = async (spec: RequestSpec): Promise<unknown> => {
      sent.push(spec);
      const answer = answers[sent.length - 1];
      if (answer instanceof Error) throw answer;
      return answer;
    };
    return { sent, request };
  }

  it('connects the app only where none is, and says how that ended', async () => {
    const connected = gateway({ object: 'alert_slack_app' });
    assert.equal(await connectSlackApp(connected.request, BODY), 'connected');
    assert.deepEqual(
      connected.sent.map((spec) => [spec.method, spec.url, spec.headers['if-none-match'], JSON.parse(spec.body!)]),
      [['PUT', '/control/v1/alert-slack/app', '*', { clientId: '1234567890.9876543210', clientSecret: 'placeholder-client-secret' }]],
    );
    for (const [name, answer, outcome] of [
      ['another administrator connected one meanwhile', new HttpError(409, 'a Slack app is already connected', 'slack_app_already_connected'), 'meanwhile'],
      ['a connection reset', new TypeError('Failed to fetch'), 'unknown'],
      ["a proxy's error page in the gateway's place", controlRefusal(502, '<html>Bad Gateway</html>'), 'unknown'],
    ] as const) {
      assert.equal(await connectSlackApp(gateway(answer).request, BODY), outcome, name);
    }
    const refusal = new HttpError(400, 'clientSecret: not a Slack Client Secret', 'validation_failed');
    await assert.rejects(connectSlackApp(gateway(refusal).request, BODY), refusal, 'a refusal is the form\'s to show');
    await assert.rejects(connectSlackApp(gateway(STEP_UP).request, BODY), STEP_UP, 'a step-up is the form\'s to ask for');
  });


  /** What start answers when no Slack app is connected, as `slackInstallRefusalWords` words it. */
  const GONE: SlackInstallNotice = { tone: 'err', words: 'No Slack app is connected any more, so nothing was created. Connect one to continue.', manageUrl: null, slackAppGone: true };
  const LIMIT: SlackInstallNotice = { tone: 'err', words: 'This gateway already has 10 connections, the most it keeps, so no connection was created. Delete one to create another.', manageUrl: null };

  /**
   * Continue in Slack from the drawer, recording each step: `outcome` is how
   * connecting ends ('none' with an app connected already), `starts` what
   * each start answers in turn (null: the tab is on its way to Slack), and
   * `abortAfter` the step after which the drawer is gone.
   */
  async function continued(options: {
    readonly outcome: SlackConnectOutcome | null | 'none';
    readonly starts?: readonly (SlackInstallNotice | null)[];
    readonly storage?: boolean;
    readonly abortAfter?: 'connect' | 'start';
  }) {
    const steps: string[] = [];
    const controller = new AbortController();
    const after = (step: 'connect' | 'start') => {
      if (options.abortAfter === step) controller.abort();
    };
    const starts = [...(options.starts ?? [null])];
    const notice = await continueThroughSlackApp({
      connect:
        options.outcome === 'none'
          ? null
          : async () => {
              steps.push('connect');
              after('connect');
              return options.outcome as SlackConnectOutcome | null;
            },
      storageUsable: () => (steps.push('storage'), options.storage ?? true),
      start: async () => {
        steps.push('start');
        after('start');
        return starts.shift() ?? null;
      },
      wait: async (ms) => void steps.push(`wait ${ms}`),
      signal: controller.signal,
    });
    return [notice, steps] as const;
  }

  it('opens Slack once the app is connected, with one choice of Continue in Slack, and never before', async () => {
    assert.deepEqual(await continued({ outcome: 'connected' }), [null, ['storage', 'connect', 'start']], 'connected, then on to Slack');
    assert.deepEqual(await continued({ outcome: null }), [null, ['storage', 'connect']], 'refused: the drawer stays with the refusal, and nothing starts');
    assert.deepEqual(await continued({ outcome: 'unknown' }), [null, ['storage', 'connect']], 'no answer: nothing starts until the settings show the app');
    assert.deepEqual(await continued({ outcome: 'meanwhile' }), [null, ['storage', 'connect']], 'another administrator\'s app: nothing starts with it until it is chosen');
    assert.deepEqual(await continued({ outcome: 'none' }), [null, ['start']], 'an app connected already: straight to Slack, the tab\'s storage probed by start itself');
    assert.deepEqual(await continued({ outcome: 'connected', starts: [LIMIT] }), [LIMIT, ['storage', 'connect', 'start']], 'start\'s refusal is the drawer\'s to show');
    // Connected here, or found connected meanwhile, the drawer goes on as the page would with an app, whatever the settings read before say.
    assert.equal(drawerSlackSetup('connect', true), 'ready');
    assert.equal(drawerSlackSetup('connect', false), 'connect');
    for (const setup of ['no_https', 'elsewhere', 'ready'] as const) assert.equal(drawerSlackSetup(setup, true), setup);
  });



  it('starts nothing once the drawer is gone, however late connecting answers', async () => {
    assert.deepEqual(await continued({ outcome: 'connected', abortAfter: 'connect' }), [null, ['storage', 'connect']]);
    assert.deepEqual(await continued({ outcome: 'connected', starts: [GONE, null], abortAfter: 'start' }), [null, ['storage', 'connect', 'start']], 'nor asks start again');
  });
});

describe('the drawer\'s footer', () => {
  const footer = (state: { readonly viaSlack?: boolean; readonly connecting?: boolean; readonly starting?: boolean; readonly saving?: boolean; readonly problem?: string | null }) =>
    renderToStaticMarkup(
      <ChannelDrawerFooter
        problem={state.problem ?? null}
        viaSlack={state.viaSlack ?? true}
        connecting={state.connecting ?? false}
        starting={state.starting ?? false}
        saving={state.saving ?? false}
        unchanged={false}
        saveLabel="Create Slack connection"
        onCancel={() => undefined}
        onStart={() => undefined}
        onSave={() => undefined}
      />,
    );
  const buttons = (html: string) => [...html.matchAll(/<button type="button" class="[^"]*"( disabled="")?[^>]*>([^<]*)<\/button>/g)].map(([, disabled, label]) => [label, disabled !== undefined]);


  it('keeps Cancel open while Continue in Slack is under way, so the drawer still closes, and while nothing is', () => {
    assert.deepEqual(buttons(footer({})), [['Cancel', false], ['Continue in Slack', false]]);
    assert.deepEqual(buttons(footer({ starting: true })), [['Cancel', false], ['Opening Slack…', true]]);
    assert.deepEqual(buttons(footer({ problem: 'Paste the Client ID and Client Secret.' })), [['Cancel', false], ['Continue in Slack', true]]);
  });

  it('holds Cancel while the Slack app is being connected first, so what came of it is never lost', () => {
    assert.deepEqual(buttons(footer({ connecting: true })), [['Cancel', true], ['Connecting…', true]]);
  });

});

describe('a connection\'s refusals', () => {
  it('say connection where the gateway says channel, keeping the refusal\'s code, so a step-up is still asked for', () => {
    const throttled = inConnectionWords(new HttpError(429, 'this channel was sent a test moments ago; try again in 23 s', 'test_send_throttled'));
    assert.ok(throttled instanceof HttpError);
    assert.deepEqual([throttled.status, throttled.message, throttled.code], [429, 'This connection was sent a test moments ago; try again in 23 s.', 'test_send_throttled']);
    const conflict = new HttpError(409, 'the channel changed while this edit was being saved; re-read it and retry', 'write_conflict', { param: null });
    const reworded = inConnectionWords(conflict);
    assert.ok(reworded instanceof HttpError);
    assert.deepEqual([reworded.message, reworded.code, reworded.extra], ['The connection changed while this edit was being saved. Reopen it and try again.', 'write_conflict', { param: null }]);
    // Anything already in the dashboard's words, a step-up among them, is the same error.
    const stepUp = new HttpError(403, 'confirm it is you: sign in again to continue', 'reauthentication_required');
    assert.equal(inConnectionWords(stepUp), stepUp);
    const reset = new TypeError('Failed to fetch');
    assert.equal(inConnectionWords(reset), reset);
  });
});

describe('the email form', () => {
  it('lists people, saying whose address is not verified, and takes other addresses', () => {
    const html = fields(null, 'email');
    assert.match(html, /Ada · ada@example\.com</);
    assert.match(html, /Bo · bo@example\.com \(address not verified\)/);
    assert.match(html, /<textarea [^>]*placeholder="finance@example\.com"/);
  });

  it('searches for people when the list stopped at a page', () => {
    const search = (value: string, more: boolean) => renderToStaticMarkup(
      <ChannelFields draft={channelDraft('email', null)} onChange={() => undefined} channel={null} people={[ADA, BO]} peopleSearch={{ value, onChange: () => undefined, more }} workspaces={[]} settings={SETTINGS} />,
    );
    const paged = search('', true);
    assert.match(paged, /<input type="search"[^>]*aria-label="Find people"/);
    assert.match(text(paged), /Only the first 200 people are listed; search to find anyone else\./);
    assert.doesNotMatch(text(search('rae', true)), /Only the first/, 'not while a search is shown');
    assert.doesNotMatch(text(search('', false)), /Only the first/);
    assert.doesNotMatch(fields(null, 'email'), /type="search"/, 'no search box without the means to list people');
  });

});

describe('a connection card', () => {
  it('warns when whoever set where it sends no longer administers alerts, and shows a test send per recipient', () => {
    const stale: AlertChannelView = { ...SLACK, destinationSetBy: { ...SLACK.destinationSetBy, current: false } };
    const html = renderToStaticMarkup(
      <ChannelCard
        channel={stale}
        workspaceName={(id) => id}
        test={{ channelId: stale.id, channel: stale, results: [{ recipient: { kind: 'endpoint' }, outcome: 'failed', error: 'http_gone', status: '4xx' }] }}
        busy={false}
        canSend
        onTest={() => undefined}
        onEdit={() => undefined}
        onDelete={() => undefined}
      />,
    );
    assert.match(html, /Ada last set where this connection sends, and can no longer change alert settings\. Replace its Slack URL with one you added in Slack, or delete it\./);
    assert.match(html, /<span class="chip chip-neutral">Slack<\/span>/);
    assert.match(html, /Posts to the Slack channel its incoming webhook was made for/);
    assert.match(html, /<span class="chip chip-err">The Slack channel: Not sent: Slack no longer accepts this webhook: it was removed, or its Slack channel was archived or deleted \(4xx\)<\/span>/);
    assert.deepEqual([...html.matchAll(/<button [^>]*>([^<]*)<\/button>/g)].map(([, label]) => label), ['Send test', 'Edit', 'Delete']);
    assert.doesNotMatch(html, /curl|secret/i);
  });

  it('shows a test only while the connection is as the test went through it, and still offers Send test once it goes', () => {
    const test: AlertChannelTestView = { channelId: SLACK.id, channel: SLACK, results: [{ recipient: { kind: 'endpoint' }, outcome: 'sent', error: null, status: '2xx' }] };
    assert.match(channelCard(SLACK, { test }), /<div class="row" role="status" aria-label="Test of Ops in Slack"><span class="chip chip-ok">The Slack channel: Sent \(2xx\)<\/span><\/div>/);
    // Its URL replaced, here or by anyone else, or reconnected: the connection was written since.
    const replaced = channelCard({ ...SLACK, updatedAt: '2026-10-19T12:09:43.653Z' }, { test });
    assert.doesNotMatch(replaced, /aria-label="Test of Ops in Slack"/);
    assert.doesNotMatch(replaced, /chip-(ok|err)/);
    assert.deepEqual(buttons(replaced), ['Send test', 'Edit', 'Delete']);
  });

});

describe('the Slack app card', () => {
  /** The card's chip. */
  const chip = (html: string) => /<h4 id="alert-slack-app">Slack app<\/h4><span class="chip chip-(\w+)">([^<]*)<\/span>/.exec(html)?.slice(1, 3);

  it('once connected, shows the app in order, never its secret, and offers to replace its credentials or disconnect it', () => {
    const html = card(...slackAppState('connected'));
    assert.deepEqual(chip(html), ['neutral', 'Not used yet']);
    assert.match(html, /<section class="um-card" aria-labelledby="alert-slack-app">/, 'named by its heading alone, not its chip');
    assert.match(html, /<h4 id="alert-slack-app">/, 'a card under the Settings heading');
    assert.match(text(html), /Slack channels are picked in Slack through this app\. Slack checks its credentials when the first Slack connection is created\./);
    assert.deepEqual([...html.matchAll(/<dt>([^<]*)<\/dt>/g)].map(([, name]) => name), ['Client ID', 'Connected by', 'Last set', 'Redirect URL']);
    assert.match(html, /<dt>Client ID<\/dt><dd class="mono">1234567890\.9876543210<\/dd>/);
    assert.match(html, /<dt>Connected by<\/dt><dd>Ada<\/dd>/);
    assert.ok(html.includes(`<dt>Redirect URL</dt><dd><code>${REDIRECT_URL}</code></dd>`));
    assert.deepEqual(buttons(html), ['Replace credentials', 'Disconnect']);
    assert.doesNotMatch(html, /<input\b/, 'the credentials form opens only to replace them');
    assert.doesNotMatch(html, /um-banner/);
    assert.ok(text(html).includes(COLLABORATOR_WORDS));
    assert.doesNotMatch(html, /curl/i);
  });





  it('with no app and Slack connections left, says they keep posting and offers only to connect one', () => {
    const html = card(...slackAppState('not connected, with Slack connections left'));
    assert.deepEqual(chip(html), ['neutral', 'Not connected']);
    assert.match(text(html), /No Slack app is connected, so Slack channels cannot be picked in Slack, and Slack connections cannot be reconnected\. Those already created keep posting\./);
    assert.deepEqual(buttons(html), ['Connect a Slack app']);
    assert.doesNotMatch(html, /<input\b|<dl\b/);
  });

  it('takes replacement credentials in the same write-only fields', () => {
    const html = renderToStaticMarkup(<SlackAppCredentials draft={{ clientId: APP.clientId, clientSecret: 'typedSecretValue123' }} onChange={() => undefined} />);
    assert.match(html, /<span class="field-label">Client ID<\/span>/);
    assert.match(html, /<input [^>]*type="password"[^>]*value="typedSecretValue123"/, 'what is being typed, in a field that hides it');
    assert.match(text(html), /The Client Secret is sealed here and never shown again\./);
    assert.match(text(html), /Slack cannot check them until a Slack connection is first created through the app, so a wrong Client Secret shows only then\./);
  });

});

describe('words a solo install reads', () => {
  /** Every Slack screen of the Delivery tab: the card in each state, connecting from it, and a new Slack connection's fields on a page at each setup. */
  const slackScreens = (): readonly string[] => [
    ...SLACK_APP_STATES.map(([, settings, setup]) => card(settings, setup)),
    SLACK_APP_DISCONNECT_WORDS,
    connectFields(),
    renderToStaticMarkup(<SlackConnectFooter problem="Paste the Client ID and Client Secret." pending={false} onCancel={() => undefined} onConnect={() => undefined} />),
    slackFields('add_to_slack'),
    slackFields('add_to_slack', 'ready', slackSettings({ ...APP, redirectCurrent: false, seenAs: { appId: 'A0CANARYAPP', teamName: 'Acme' } })),
    slackFields('add_to_slack', 'connect', slackSettings(null)),
    ...(['ready', 'connect', 'elsewhere', 'no_https'] as const).map((setup) => slackFields('paste', setup)),
  ];


  it('calls Slack\'s workspace a Slack workspace, never a bare workspace beside the gateway\'s own', () => {
    // The webhook URL's steps and field; the rest of the form filters by the gateway's own workspaces.
    const urlField = /<ol class="um-card-steps">.*?<label class="field" for="[^"]*-url"[^>]*>.*?<\/label>/su.exec(fields(null, 'slack'))?.[0];
    assert.ok(urlField !== undefined);
    // The Slack part of a new Slack connection's form, without the gateway's own workspaces it filters by.
    const slackPart = (html: string) => (html.includes('per-key default budgets') ? html.slice(html.indexOf('per-key default budgets')) : html);
    const slack = [urlField, ...slackScreens().map(slackPart)];
    assert.deepEqual(slack.flatMap((html) => [...text(html).matchAll(/(?<!Slack )\bworkspaces?\b/gi)].map(([word]) => word)), []);
  });
});
