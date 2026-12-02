// Where an alert links: the Spend tab of what it is about for a reader who
// may open it, the nearest page they may open otherwise, the month its period
// was in, and an absolute link only under the public URL.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { SpendAlert } from '@tokedex/ports';
import { absoluteLink, alertLinks, alertMonth } from './links.js';
import { ORG_READER, type AlertReader } from './visibility.js';

const W = 'ws_01J9ZX0000000000000000SRCH';
const ME = 'usr_01J9ZX0000000000000000DAN1';
const OCT_15 = Date.UTC(2026, 9, 15, 12);

type Linked = Pick<SpendAlert, 'scope' | 'subject' | 'observedAt' | 'windowEnd'>;

function alert(scope: SpendAlert['scope'], workspaceId: string | null, overrides: Partial<Linked> = {}): Linked {
  return {
    scope,
    subject: { target: { kind: 'org' }, appliesVia: 'explicit', workspaceId, budgetWorkspaceId: null, keyOwnerUserId: scope.kind === 'key' ? ME : null, names: { workspace: null, key: null } },
    observedAt: OCT_15,
    windowEnd: Date.UTC(2026, 10, 1),
    ...overrides,
  };
}

const workspaceAdmin: AlertReader = { kind: 'user', userId: 'usr_01J9ZX0000000000000000TAR1', grants: [{ permissions: ['spend.read', 'budgets.read'], scope: { workspaceIds: [W] } }] };
const developer: AlertReader = {
  kind: 'user',
  userId: ME,
  grants: [
    { permissions: ['budgets.read'], scope: { workspaceIds: [W] } },
    { permissions: ['spend.read'], scope: { workspaceIds: [W], self: true } },
  ],
};
const budgetsOnly: AlertReader = { kind: 'management_key', userId: null, grants: [{ permissions: ['budgets.read'], scope: {} }] };

describe('spend alerts: links', () => {
  it('links a workspace\'s Spend tab for a reader of its spend, and its overview otherwise', () => {
    const about = alert({ kind: 'workspace', id: W }, W);
    assert.deepEqual(alertLinks(about, workspaceAdmin), { spend: `/spend/?ws=${W}&month=2026-10`, fallback: null });
    assert.deepEqual(alertLinks(about, ORG_READER), { spend: `/spend/?ws=${W}&month=2026-10`, fallback: null });
    // A developer's spend reach is their own keys: the workspace's Spend tab is not theirs.
    assert.deepEqual(alertLinks(about, developer), { spend: null, fallback: `/settings/?ws=${W}` });
  });



  it('reads a person\'s spend by person where their budget binds them, and opens them on Members otherwise', () => {
    const within = { ...alert({ kind: 'member', id: `${W}:${ME}` }, W), subject: { target: { kind: 'user' as const, id: ME }, appliesVia: 'explicit' as const, workspaceId: W, budgetWorkspaceId: W, keyOwnerUserId: ME, names: { workspace: null, key: null } } };
    assert.deepEqual(alertLinks(within, workspaceAdmin), { spend: `/spend/?ws=${W}&month=2026-10&by=person`, fallback: null });
    // A developer reads only their own spend there: the workspace's Spend, which shows theirs.
    assert.deepEqual(alertLinks(within, developer), { spend: `/spend/?ws=${W}&month=2026-10`, fallback: null });
    const across = { ...within, scope: { kind: 'user' as const, id: ME }, subject: { ...within.subject, workspaceId: null, budgetWorkspaceId: null } };
    assert.deepEqual(alertLinks(across, ORG_READER), { spend: '/spend/?ws=all&month=2026-10&by=person', fallback: null });
    assert.deepEqual(alertLinks(across, budgetsOnly), { spend: null, fallback: null }, 'no page for a reader of neither the spend nor the person');
    const peopleReader: AlertReader = { kind: 'management_key', userId: null, grants: [{ permissions: ['budgets.read', 'users.read'], scope: {} }] };
    assert.deepEqual(alertLinks(across, peopleReader), { spend: null, fallback: `/members/?user=${ME}&userTab=budget` });
  });

  it('reads a model\'s spend by model, in its workspace or across every workspace', () => {
    const subject = (workspaceId: string | null) => ({ target: { kind: 'model' as const, id: 'acme/lark-2', ...(workspaceId === null ? {} : { within: { kind: 'workspace' as const, id: workspaceId } }) }, appliesVia: 'explicit' as const, workspaceId, budgetWorkspaceId: workspaceId, keyOwnerUserId: null, names: { workspace: null, key: null } });
    const within = { ...alert({ kind: 'model', id: `${W}:acme/lark-2` }, W), subject: subject(W) };
    assert.deepEqual(alertLinks(within, workspaceAdmin), { spend: `/spend/?ws=${W}&month=2026-10&by=model`, fallback: null });
    // A developer reads only their own spend there, not everyone's on the model: the workspace's settings.
    assert.deepEqual(alertLinks(within, developer), { spend: null, fallback: `/settings/?ws=${W}` });
    const across = { ...alert({ kind: 'model', id: 'org_default:acme/lark-2' }, null), subject: subject(null) };
    assert.deepEqual(alertLinks(across, ORG_READER), { spend: '/spend/?ws=all&month=2026-10&by=model', fallback: null });
    assert.deepEqual(alertLinks(across, budgetsOnly), { spend: null, fallback: '/workspaces/' });
  });

  it('names the month the period was in when it was seen, even when it was seen after the period ended', () => {
    // Live, inside the month.
    assert.equal(alertMonth({ observedAt: OCT_15, windowEnd: Date.UTC(2026, 10, 1) }), '2026-10');
    // Settled up after September ended: September, not October.
    assert.equal(alertMonth({ observedAt: Date.UTC(2026, 9, 1, 0, 30), windowEnd: Date.UTC(2026, 9, 1) }), '2026-09');
    // A day window that ended at midnight on the 1st belongs to the month before.
    assert.equal(alertMonth({ observedAt: Date.UTC(2026, 9, 1, 0, 5), windowEnd: Date.UTC(2026, 9, 1) }), '2026-09');
    // A lifetime budget has no period: the month it was seen.
    assert.equal(alertMonth({ observedAt: OCT_15, windowEnd: null }), '2026-10');
    const settled = alert({ kind: 'workspace', id: W }, W, { observedAt: Date.UTC(2026, 9, 1, 0, 30), windowEnd: Date.UTC(2026, 9, 1) });
    assert.equal(alertLinks(settled, ORG_READER).spend, `/spend/?ws=${W}&month=2026-09`);
  });

  it('is absolute only under the public URL, and only for a path on it', () => {
    assert.equal(absoluteLink(null, '/spend/?ws=all'), null);
    assert.equal(absoluteLink('https://gateway.example.com', '/spend/?ws=all'), 'https://gateway.example.com/spend/?ws=all');
    assert.equal(absoluteLink('https://gateway.example.com', null), null);
    assert.equal(absoluteLink('https://gateway.example.com', '//evil.example/x'), null);
    assert.equal(absoluteLink('https://gateway.example.com', 'https://evil.example/'), null);
  });
});
