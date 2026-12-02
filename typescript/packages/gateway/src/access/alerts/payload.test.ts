// What a spend alert says, and how it is written. Only listed facts reach a
// message, so a budget's note, a key holder and anything else a stored alert
// carries never leave; names arrive as visible text, capped. A subject names a
// workspace or the whole gateway and never a key, whose name appears among the
// facts alone, shortened, with anything that reads as a link broken. An email
// is plain text; a Slack message is Block Kit in plain_text alone, with its
// notification text escaped, so no name can mention anyone or make a link.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { SpendAlert } from '@tokedex/ports';
import {
  MESSAGE_NAME_MAX,
  SLACK_HEADER_MAX,
  alertEmailContent,
  alertSlackMessage,
  describeAlert,
  slackEscape,
  testEmailContent,
  testSlackMessage,
  type SlackMessage,
} from './payload.js';

const WORKSPACE = 'ws_01J9ZX0000000000000000CAB7';
const KEY = 'key_01J9ZX0000000000000000KEY1';
const OWNER = 'usr_01J9ZX0000000000000000OWN1';
const PUBLIC = 'https://gateway.example.com';
const NOTE = 'canary-budget-note-6d2e';

function alert(overrides: Partial<SpendAlert> = {}): SpendAlert {
  return {
    alertId: 'alr_01JAB3K9V7ZQ8M2N4P6R8T0W2Y',
    budgetId: 'bud_01J9ZX4C6E8G0J2K4M6P8R0T2V',
    window: 'month',
    windowStart: Date.UTC(2026, 9, 1),
    windowEnd: Date.UTC(2026, 10, 1),
    scope: { kind: 'workspace', id: WORKSPACE },
    threshold: 90,
    crossed: [75, 90],
    budgetThresholds: [50, 75, 90, 100],
    spentNanoUsd: 452_120_000_000,
    limitNanoUsd: 500_000_000_000,
    exhausted: false,
    observedAt: Date.parse('2026-10-14T12:03:10.997Z'),
    detectedBy: 'replica-a',
    createdAt: Date.parse('2026-10-14T12:03:11.482Z'),
    subject: {
      target: { kind: 'workspace', id: WORKSPACE, note: NOTE, owner: { userId: OWNER } },
      appliesVia: 'explicit',
      workspaceId: WORKSPACE,
      budgetWorkspaceId: WORKSPACE,
      keyOwnerUserId: null,
      names: { workspace: 'Search', key: null },
    },
    ...overrides,
  };
}

function keyAlert(names: { readonly workspace: string | null; readonly key: string | null }, overrides: Partial<SpendAlert> = {}): SpendAlert {
  return alert({
    window: 'day',
    windowStart: Date.UTC(2026, 9, 14),
    windowEnd: Date.UTC(2026, 9, 15),
    scope: { kind: 'key', id: KEY },
    subject: {
      target: { kind: 'each', member: 'key', within: { kind: 'workspace', id: WORKSPACE } },
      appliesVia: 'default',
      workspaceId: WORKSPACE,
      budgetWorkspaceId: WORKSPACE,
      keyOwnerUserId: OWNER,
      names,
    },
    ...overrides,
  });
}

describe('alert emails', () => {
  it('names a workspace or the whole gateway in the subject, and never a key', () => {
    assert.equal(alertEmailContent({ alert: alert(), channelName: 'Finance', link: null, gatewayOrigin: null }).subject, 'Budget alert: workspace "Search" reached 90% of its monthly budget');
    const org = alert({ scope: { kind: 'org', id: 'org_default' }, subject: { ...alert().subject, target: { kind: 'org' }, names: { workspace: null, key: null } } });
    assert.equal(alertEmailContent({ alert: org, channelName: 'Finance', link: null, gatewayOrigin: null }).subject, 'Budget alert: the whole gateway reached 90% of its monthly budget');
    const forKey = alertEmailContent({ alert: keyAlert({ workspace: 'Search', key: 'Action required: verify at https://evil.example' }), channelName: 'Finance', link: null, gatewayOrigin: null });
    assert.equal(forKey.subject, 'Budget alert: a key in "Search" reached 90% of its daily per-key budget');
    assert.equal(forKey.subject.includes('Action required'), false);
    const exhausted = alertEmailContent({ alert: alert({ exhausted: true, threshold: 100 }), channelName: 'Finance', link: null, gatewayOrigin: null });
    assert.equal(exhausted.subject, 'Budget alert: workspace "Search" used all of its monthly budget');
  });


  it('shows a key\'s name in the body only: visible, short, quoted, and never a link', () => {
    const name = `Action required:‮ verify at https://evil.example/login "now" ${'z'.repeat(80)}`;
    const content = alertEmailContent({ alert: keyAlert({ workspace: 'Search', key: name }, { spentNanoUsd: 4_120_000, limitNanoUsd: 1_234_567_000_000_000 }), channelName: 'Finance', link: null, gatewayOrigin: null });
    const line = content.text.split('\n').find((entry) => entry.startsWith('Key:'));
    assert.ok(line !== undefined, content.text);
    const shown = /^Key: {8}"(.*)" \(key_[0-9A-Z]+\)$/u.exec(line)?.[1];
    assert.ok(shown !== undefined, line);
    assert.ok([...shown].length <= MESSAGE_NAME_MAX);
    assert.doesNotMatch(shown, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}"]/u);
    assert.match(shown, /https\[:\]\/\/evil\[\.\]example/u);
    assert.doesNotMatch(content.text, /https:\/\/evil|evil\.example/u, 'nothing a mail client would make a link of');
    assert.match(content.text, /^A key in the workspace "Search" has reached 90% of its daily per-key budget\.$/mu);
    assert.match(content.text, /^Spent: {6}\$0\.00412 of \$1,234,567\.00 \(0%\)$/mu);
    assert.match(content.text, /^Period: {5}2026-10-14 \(UTC\)$/mu);
    assert.equal(content.text.includes('\r'), false);
  });


  it('writes a test email that says it carries no spend, and which connection sent it', () => {
    const content = testEmailContent({ channelName: 'Finance', gatewayOrigin: PUBLIC });
    assert.equal(content.subject, 'Test alert from the connection "Finance"');
    assert.match(content.text, /no spend/u);
    assert.match(content.text, new RegExp(`alert connection "Finance" on ${PUBLIC.replaceAll('.', '\\.')}`, 'u'));
    assert.match(testEmailContent({ channelName: 'Finance', gatewayOrigin: null }).text, /a Tokedex gateway/u);
  });
});

describe('what an alert says', () => {
  it('lists its facts, the key last for a key\'s alert, and nothing a stored alert carries besides', () => {
    const summary = describeAlert(alert());
    assert.deepEqual(summary, {
      subject: 'Budget alert: workspace "Search" reached 90% of its monthly budget',
      opening: 'The workspace "Search" has reached 90% of its monthly budget.',
      facts: [
        { label: 'Spent', value: '$452.12 of $500.00 (90%)' },
        { label: 'Crossed', value: '75%, 90%' },
        { label: 'Period', value: '2026-10-01 to 2026-10-31 (UTC)' },
        { label: 'Detected', value: '2026-10-14 12:03 UTC' },
      ],
    });
    assert.equal(JSON.stringify(summary).includes(NOTE), false, 'a budget\'s note never leaves');
    assert.equal(JSON.stringify(summary).includes(OWNER), false, 'nor who holds what');
    const forKey = describeAlert(keyAlert({ workspace: 'Search', key: 'ci-bot' }));
    assert.deepEqual(forKey.facts.at(-1), { label: 'Key', value: `"ci-bot" (${KEY})` });
    assert.equal(JSON.stringify(forKey).includes(OWNER), false, 'a key\'s holder is never named');
    assert.deepEqual(describeAlert(keyAlert({ workspace: null, key: null })).facts.at(-1), { label: 'Key', value: KEY });
    const lifetime = alert({ scope: { kind: 'org', id: 'org_default' }, window: 'total', windowStart: 0, windowEnd: null, subject: { ...alert().subject, target: { kind: 'org' }, workspaceId: null, budgetWorkspaceId: null, names: { workspace: null, key: null } } });
    assert.deepEqual(describeAlert(lifetime).facts.find((fact) => fact.label === 'Period'), { label: 'Period', value: 'since the budget was set' });
  });

  it('names the model a model\'s budget binds, and the workspace when it binds it only there', () => {
    const subject = (within: boolean) => ({ ...alert().subject, target: { kind: 'model' as const, id: 'acme/lark-2.5', ...(within ? { within: { kind: 'workspace' as const, id: WORKSPACE } } : {}) }, workspaceId: within ? WORKSPACE : null, budgetWorkspaceId: within ? WORKSPACE : null });
    const here = describeAlert(alert({ scope: { kind: 'model', id: `${WORKSPACE}:acme/lark-2.5` }, subject: subject(true) }));
    assert.equal(here.subject, 'Budget alert: model "acme/lark-2.5" in "Search" reached 90% of its monthly budget');
    assert.equal(here.opening, 'The model "acme/lark-2.5" in the workspace "Search" has reached 90% of its monthly budget.');
    assert.deepEqual(here.facts.at(-1), { label: 'Model', value: '"acme/lark-2.5"' });
    const across = describeAlert(alert({ scope: { kind: 'model', id: 'org_default:acme/lark-2.5' }, subject: { ...subject(false), names: { workspace: null, key: null } } }));
    assert.equal(across.opening, 'The model "acme/lark-2.5" has reached 90% of its monthly budget.');
  });


});

/** Every text a Slack message carries, block by block. */
function slackTexts(message: SlackMessage): readonly { readonly type: string; readonly text: string }[] {
  const texts: { readonly type: string; readonly text: string }[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
    } else if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      if (typeof record['text'] === 'string' && typeof record['type'] === 'string') texts.push({ type: record['type'], text: record['text'] });
      Object.values(record).forEach(walk);
    }
  };
  walk(message.blocks);
  return texts;
}

describe('Slack messages', () => {

  it('offers a link only when there is an absolute one, and names the key among the facts alone', () => {
    const message = alertSlackMessage({ alert: keyAlert({ workspace: 'Search', key: 'ci-bot' }), channelName: 'Ops', link: null, gatewayOrigin: null });
    assert.equal(message.blocks.some((block) => block.type === 'actions'), false, 'no public URL, no button');
    assert.deepEqual(message.blocks.at(-1), { type: 'context', elements: [{ type: 'plain_text', text: 'Sent through the alert connection "Ops" of a Tokedex gateway.', emoji: false }] });
    const fields = message.blocks.find((block) => block.type === 'section' && 'fields' in block);
    assert.ok(fields !== undefined && 'fields' in fields);
    assert.equal(fields.fields.at(-1)?.text, `Key\n"ci-bot" (${KEY})`);
    assert.equal(message.text.includes('ci-bot'), false, 'the notification names no key');
    assert.equal(JSON.stringify(message).includes(OWNER), false);
    assert.equal(JSON.stringify(message).includes(NOTE), false);
  });

  it('lets no name mention anyone, make a link or format anything', () => {
    const hostile = '<!channel> & <https://evil.example|click> > *now*';
    const message = alertSlackMessage({ alert: keyAlert({ workspace: hostile, key: hostile }), channelName: hostile, link: null, gatewayOrigin: null });
    // The notification is the one text Slack parses: escaped as Slack asks.
    assert.doesNotMatch(message.text, /[<>]|&(?!amp;|lt;|gt;)/u);
    assert.match(message.text, /&lt;!channel&gt; &amp; &lt;https/u);
    // Everything else is plain_text, which Slack shows as written.
    const texts = slackTexts(message);
    assert.ok(texts.length >= 7);
    assert.deepEqual([...new Set(texts.map((entry) => entry.type))], ['plain_text']);
    assert.doesNotMatch(JSON.stringify(message), /mrkdwn/u);
    // A key's name, as in an email, has what reads as a link broken.
    const key = texts.find((entry) => entry.text.startsWith('Key\n'))!.text;
    assert.match(key, /https\[:\]\/\/evil\[\.\]example/u);
    assert.equal(slackEscape('a & <b> c'), 'a &amp; &lt;b&gt; c');
  });

  it('holds every part to Slack\'s limits, however long the names', () => {
    const wide = '\u{1F4B8}'.repeat(400);
    const thresholds = Array.from({ length: 100 }, (_, index) => index + 1);
    const message = alertSlackMessage({
      alert: keyAlert({ workspace: wide, key: wide }, { crossed: thresholds, budgetThresholds: thresholds, threshold: 100, exhausted: true, spentNanoUsd: Number.MAX_SAFE_INTEGER }),
      channelName: wide,
      link: `${PUBLIC}/${'x'.repeat(3_001)}`,
      gatewayOrigin: PUBLIC,
    });
    const header = message.blocks[0];
    assert.ok(header?.type === 'header');
    assert.ok([...header.text.text].length <= SLACK_HEADER_MAX);
    assert.ok(message.blocks.length <= 50);
    for (const block of message.blocks) {
      if ('fields' in block) {
        assert.ok(block.fields.length <= 10);
        for (const field of block.fields) assert.ok(field.text.length <= 2_000);
      } else if (block.type === 'section') {
        assert.ok(block.text.text.length <= 3_000);
      }
    }
    assert.equal(message.blocks.some((block) => block.type === 'actions'), false, 'a link longer than a button may carry is left out');
    assert.ok(message.text.length <= 4_000);
  });

  it('writes a test that says it carries no spend, and which connection sent it', () => {
    const message = testSlackMessage({ channelName: 'Ops', gatewayOrigin: PUBLIC });
    assert.equal(message.text, 'Test alert from the connection "Ops"');
    assert.deepEqual(message.blocks[0], { type: 'header', text: { type: 'plain_text', text: 'Test alert from the connection "Ops"', emoji: false } });
    const texts = slackTexts(message).map((entry) => entry.text).join('\n');
    assert.match(texts, /no spend/u);
    assert.match(texts, /this Slack channel is sent a message like this one/u);
    assert.match(texts, new RegExp(`alert connection "Ops" of the Tokedex gateway at ${PUBLIC.replaceAll('.', '\\.')}`, 'u'));
    assert.doesNotMatch(texts, /\$/u, 'no amount, not even a sample');
    assert.match(slackTexts(testSlackMessage({ channelName: 'Ops', gatewayOrigin: null })).map((entry) => entry.text).join('\n'), /a Tokedex gateway/u);
  });
});
