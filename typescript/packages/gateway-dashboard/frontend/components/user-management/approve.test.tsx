// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { RequestSpec } from '../../../src/client.js';
import { parseStagedChangePreview, stagedBatchView } from '../../../src/user-management/workspaces.js';
import { HttpError } from '../gateway.js';
import { PENDING_APPROVAL_KEY, StagedChangePreviewView, approveStaged, resumeApproval, type ApprovalDeps } from './approve.js';

const NOW = Date.UTC(2026, 11, 8, 12);
const STAGED_ID = 'stg_AAAAAAAAAAAAAAAAAAAAAA';
const providerName = (providerId: string) => (providerId === 'okta' ? 'Okta' : providerId);
const okta = (group: string, role: string, extra: Record<string, unknown> = {}) => ({ providerId: 'okta', group, role, ...extra });
const month = (limit: string) => ({ budget: { window: 'month', limit } });

function previewReply(edits: readonly Record<string, unknown>[], editCount: number, review: Record<string, unknown> = {}) {
  return {
    object: 'staged_change_preview', id: STAGED_ID, editCount, edits,
    token: { id: 'mk_cli', name: 'tdx on laptop' }, stagedAt: new Date(NOW - 60_000).toISOString(), expiresAt: new Date(NOW + 9 * 60_000).toISOString(),
    review: { object: 'access_review', kind: 'workspace.idp_bindings', changes: [], widening: [], bindingsNarrowed: [], requiresAcknowledgment: true, digest: 'sha256:0123456789abcdef', ...review },
    refusal: null,
  };
}

function rendered(reply: unknown, confirmed = false): string {
  const preview = parseStagedChangePreview(reply);
  return renderToStaticMarkup(<StagedChangePreviewView preview={preview} view={stagedBatchView(preview, providerName)} providerName={providerName} now={NOW} busy={false} confirmed={confirmed}
    onApprove={() => undefined} onDeny={() => undefined} onBack={() => undefined} />);
}

/** A tab's sessionStorage. */
function storage() {
  const items = new Map<string, string>();
  return { items, getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key) };
}

/** A gateway that asks for a fresh sign-in on approve and answers a preview, recording what the page sent. */
function gateway(reply: unknown) {
  const sent: string[] = [];
  return {
    sent,
    request: async (spec: RequestSpec) => {
      sent.push(`${spec.method} ${spec.url}`);
      if (spec.url.endsWith('/approve')) throw new HttpError(403, 'confirm it is you, after reading this change, to approve it', 'reauthentication_required');
      return reply;
    },
  };
}

describe('the staged change approval page', () => {
  const research = { workspaceId: 'ws_research', name: 'Research', slug: 'research',
    before: [okta('eng', 'viewer', month('10.00')), okta('ops', 'developer')],
    bindings: [okta('data', 'viewer'), okta('eng', 'developer', month('50.00'))] };
  const lab = { workspaceId: 'ws_lab', name: 'Lab', slug: 'lab', before: [okta('legacy', 'viewer')], bindings: [] };
  const small = previewReply([research, lab], 4);

  it('shows the added, removed and changed bindings with budgets, warns of a last binding removed, and needs a fresh click after an identity-provider confirmation', async () => {
    const page = rendered(small);
    assert.match(page, /Added \(1\)<\/h3><ul class="approve-rows"><li><strong class="mono">data<\/strong> \(Okta\): Viewer, no budget/u);
    assert.match(page, /Changed \(1\)<\/h3><ul class="approve-rows"><li><strong class="mono">eng<\/strong> \(Okta\): Viewer → Developer; \$10\.00 a month → \$50\.00 a month/u);
    const budgetOnly = rendered(previewReply([{ ...research, before: [okta('eng', 'developer', month('10.00'))], bindings: [okta('eng', 'developer', month('50.00'))] }], 1));
    assert.match(budgetOnly, /<strong class="mono">eng<\/strong> \(Okta\): Developer; \$10\.00 a month → \$50\.00 a month/u, 'an unchanged role is named once');
    assert.match(page, /Removed \(1\)<\/h3><ul class="approve-rows"><li><strong class="mono">ops<\/strong> \(Okta\): was Developer, no budget/u);
    const named = rendered(previewReply([{ ...research, before: [], bindings: [okta('grp-7f3a', 'viewer', { pushed: true, groupName: 'Engineering' })] }], 1));
    assert.match(named, /<li><strong>Engineering<\/strong> \(<span class="mono">grp-7f3a<\/span>\) \(Okta\): Viewer, no budget/u, 'the pushed group name beside its key');
    assert.match(page, /Lab loses its last group/u, 'the batch warning');
    assert.match(page, /This removes the last group in Lab/u, 'the warning in its section');

    // Approve: the gateway asks "Confirm it's you", and the person leaves for their identity provider.
    const tab = storage();
    const first = gateway(small);
    const deps = (request: ApprovalDeps['request'], principalId: string): ApprovalDeps => ({ request, confirm: () => new Promise<void>(() => undefined), storage: tab, principalId, now: () => NOW });
    void approveStaged(deps(first.request, 'usr_ada'), { stagedId: STAGED_ID, userCode: 'WDJB-MJHT', reviewDigest: 'sha256:0123456789abcdef' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(first.sent, [`POST /control/v1/staged-changes/${STAGED_ID}/approve`]);
    assert.ok(tab.items.has(PENDING_APPROVAL_KEY), 'the change is noted for the return');

    // Back from the provider: the preview loads again, and nothing is approved until another click.
    const back = gateway(small);
    const resumed = await resumeApproval(deps(back.request, 'usr_ada'));
    assert.deepEqual(back.sent, [`POST /control/v1/staged-changes/${STAGED_ID}/preview`]);
    assert.equal(resumed?.userCode, 'WDJB-MJHT');
    assert.equal(tab.items.has(PENDING_APPROVAL_KEY), false, 'read once');
    const ready = rendered(small, true);
    assert.match(ready, /You confirmed it&#x27;s you\. Read the change again, then approve it\./u);
    assert.match(ready, /<button type="button" class="btn btn-primary">Approve 4 changes in 2 workspaces<\/button>/u);

    // A password confirmation answers the same way: confirmed, and no second approve.
    const typed = gateway(small);
    assert.equal(await approveStaged({ ...deps(typed.request, 'usr_ada'), confirm: async () => undefined }, { stagedId: STAGED_ID, userCode: 'WDJB-MJHT', reviewDigest: 'sha256:0123456789abcdef' }), 'confirmed');
    assert.deepEqual(typed.sent, [`POST /control/v1/staged-changes/${STAGED_ID}/approve`]);

    // Another account back in this tab: the note is dropped, and nothing is read.
    void approveStaged(deps(gateway(small).request, 'usr_ada'), { stagedId: STAGED_ID, userCode: 'WDJB-MJHT', reviewDigest: 'sha256:0123456789abcdef' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const other = gateway(small);
    assert.equal(await resumeApproval(deps(other.request, 'usr_mo')), null);
    assert.deepEqual(other.sent, []);
    assert.equal(tab.items.has(PENDING_APPROVAL_KEY), false);
  });

  it('shows a 50-edit batch with the summary and warnings first, every workspace open with only unchanged rows collapsed, and the counts on the button', () => {
    const numbered = (prefix: string, count: number, role: string, extra: Record<string, unknown> = {}) => Array.from({ length: count }, (_, index) => okta(`${prefix}-${String(index).padStart(2, '0')}`, role, extra));
    const alpha = { workspaceId: 'ws_alpha', name: 'Alpha', slug: 'alpha', before: numbered('kept', 2, 'viewer'),
      bindings: [...numbered('kept', 2, 'viewer'), ...numbered('new', 19, 'viewer'), okta('new-unpushed', 'viewer', { pushed: false })] };
    const beta = { workspaceId: 'ws_beta', name: 'Beta', slug: 'beta', before: numbered('team', 20, 'viewer'), bindings: numbered('team', 20, 'developer') };
    const gamma = { workspaceId: 'ws_gamma', name: 'Gamma', slug: 'gamma', before: [...numbered('old', 9, 'viewer'), okta('opsе', 'viewer')], bindings: [] };
    const page = rendered(previewReply([alpha, beta, gamma], 50, {
      widening: [{ path: 'workspaces.beta.idpBindings', reason: 'group bound to a higher role', providerId: 'okta', group: 'team-00', role: 'developer' }],
    }));

    const summary = page.indexOf('50 changes in 3 workspaces: 20 added, 20 changed, 10 removed. 1 gives access.');
    const warnings = page.indexOf('Check these first');
    const sections = [...page.matchAll(/<details class="disclosure" id="approve-(ws_\w+)" open="">/gu)];
    assert.ok(summary >= 0 && warnings > summary && sections[0]!.index! > warnings, 'the summary, then the warnings, then the sections');
    for (const warning of [
      'Group team-00 gives a higher role, Developer, in Beta.',
      'Gamma loses its last group.',
      'Okta has pushed no group new-unpushed, so this binding in Alpha gives nobody anything yet.',
      'Group ops\\u{0435} in Gamma has characters outside ASCII.',
    ]) assert.ok(page.indexOf(warning) > warnings && page.indexOf(warning) < sections[0]!.index!, warning);

    assert.deepEqual(sections.map((match) => match[1]), ['ws_beta', 'ws_gamma', 'ws_alpha'], 'every section open, the loud ones first');
    assert.equal(page.match(/<details/gu)?.length, 4, 'three sections and one collapsed list');
    assert.match(page, /<details class="disclosure"><summary>2 unchanged<\/summary>/u, 'only the unchanged rows are collapsed');
    assert.equal(page.match(/<li><strong class="mono">/gu)?.length, 52, 'every edit is shown, with the two unchanged rows');
    assert.match(page, /<button type="button" class="btn btn-primary">Approve 50 changes in 3 workspaces<\/button>/u);
  });
});
