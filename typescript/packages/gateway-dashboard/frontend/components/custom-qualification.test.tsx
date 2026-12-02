/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseCustomModels, qualificationFailures, qualificationChecks, type CustomModelRow, type RequestSpec } from '../../src/client.js';
import { CustomQualificationForm, readCustomQualification } from './custom-qualification.js';

const original: CustomModelRow = { publicModelId: 'synthetic-endpoint', origin: 'https://fixture.example.test', upstreamModelId: 'synthetic-upstream',
  protocol: 'openai.responses', revision: 'revision-a', price: { input: '2', output: '9' }, listed: true, status: 'failed', qualification: { status: 'failed', runId: 'run-a' } };
const approval = { revision: original.revision, previousRunId: 'run-a', capUsd: '0.03', consent: true };

function form(current: CustomModelRow, approved = approval, pending = false, workspaceId = 'synthetic-workspace') {
  const sent: RequestSpec[] = [];
  const errors: unknown[] = [];
  const cleared: unknown[] = [];
  const view = CustomQualificationForm({ current, approval: approved, onApproval: (capUsd, consent) => { cleared.push([capUsd, consent]); },
    submission: { error: '', pending, errorRef: { current: null }, abandon: () => undefined, fail: () => undefined, clearError: () => undefined,
      submit: async (build) => { try { sent.push(build()); } catch (error) { errors.push(error); } } },
    workspaces: { value: [{ id: 'synthetic-workspace', name: 'Synthetic workspace' }], error: '', reload: () => undefined },
    workspaceId, onWorkspaceChange: () => undefined,
    onClose: () => undefined, onSaved: () => undefined, onCancel: () => undefined, cancelError: '' });
  // Compose the actual FormDrawer, including its fieldset and footer. Only
  // the browser-only portal host is omitted from this server render.
  const drawer = view.type(view.props);
  const html = renderToStaticMarkup(<>{drawer.props.children}{drawer.props.footer}</>);
  const submit = () => {
    const data = new FormData();
    data.set('workspaceId', 'synthetic-workspace');
    view.props.onSubmit(data);
  };
  return { sent, errors, cleared, html, submit };
}


test('pending submission shows Starting until authoritative testing is read, not a false failure', () => {
  for (const status of ['pending', 'unknown', 'failed'] as const) {
    const starting = form({ ...original, status }, approval, true);
    assert.match(starting.html, /Qualification: Starting…/);
    assert.doesNotMatch(starting.html, /Qualification: Status unavailable|Run outcome unknown/);
  }
  const testing = form({ ...original, status: 'testing', qualification: { status: 'testing', runId: 'run-b' } }, approval, true);
  assert.match(testing.html, /Qualification: Testing/);
});

test('the composed qualification drawer keeps running cancellation enabled while approval controls stay locked', () => {
  const controlsOf = (html: string) => {
    const controls = new Map<string, boolean>();
    const attribute = (node: DefaultTreeAdapterTypes.Element, name: string) => node.attrs.find((attr) => attr.name === name)?.value;
    const visit = (node: DefaultTreeAdapterTypes.Node, disabledFieldset = false) => {
      if ('tagName' in node) {
        const ownDisabled = attribute(node, 'disabled') !== undefined;
        if (['button', 'input', 'select'].includes(node.tagName)) {
          const label = node.tagName === 'button'
            ? attribute(node, 'type') === 'submit' ? 'submit' : node.childNodes.map((child) => 'value' in child ? child.value : '').join('')
            : attribute(node, 'name');
          assert.ok(label);
          controls.set(label, ownDisabled || disabledFieldset);
        }
        disabledFieldset ||= node.tagName === 'fieldset' && ownDisabled;
      }
      if ('childNodes' in node) for (const child of node.childNodes) visit(child, disabledFieldset);
    };
    // These controls are not in a fieldset's first-legend exception.
    assert.doesNotMatch(html, /<legend[^>]*>[^<]*<(?:input|select|button)/);
    visit(parseFragment(html));
    return controls;
  };
  for (const pending of [true, false]) {
    const testing = form({ ...original, status: 'testing', qualification: { status: 'testing', runId: 'run-a' } }, approval, pending);
    const controls = controlsOf(testing.html);
    assert.equal(controls.get('Cancel running qualification'), false, `running cancellation must not inherit a disabled fieldset (pending=${pending})`);
    for (const field of ['workspaceId', 'capUsd', 'consent', 'submit']) {
      assert.equal(controls.get(field), true, `${field} must remain locked while Testing`);
    }
  }
  const settled = controlsOf(form(original).html);
  assert.equal(settled.has('Cancel running qualification'), false, 'a terminal run offers no running cancellation');
  for (const field of ['workspaceId', 'capUsd', 'consent', 'submit']) assert.equal(settled.get(field), false, `${field} is available for a new explicit approval`);
});

test('polled endpoint replacement cannot inherit approval for the previously reviewed semantic revision', () => {
  const replacement = { ...original, revision: 'revision-b', origin: 'https://replacement.example.test', price: { input: '7', output: '3' } };
  const changed = form(replacement);
  changed.submit();
  assert.equal(changed.sent.length, 0, 'approval for revision A must not submit B');
  assert.equal(changed.errors.length, 1);
  assert.match(changed.html, /name="capUsd"[^>]*value=""/);
  assert.doesNotMatch(changed.html, /name="consent"[^>]*checked/);
  assert.match(changed.html, /replacement\.example\.test/);
  assert.match(changed.html, /approval.*changed|changed.*approval/i);
  const renewed = form(replacement, { ...approval, revision: replacement.revision });
  renewed.submit();
  assert.equal(renewed.sent.length, 1, 'a new explicit approval for B is allowed');
  assert.equal(JSON.parse(renewed.sent[0]!.body!).revision, 'revision-b');
});

test('a competing run also invalidates cap and consent without a semantic revision change', () => {
  const changed = form({ ...original, qualification: { status: 'failed', runId: 'run-b' } });
  changed.submit();
  assert.equal(changed.sent.length, 0, 'a new previousRunId requires a new approval');
  assert.equal(changed.errors.length, 1);
  assert.match(changed.html, /name="capUsd"[^>]*value=""/);
  assert.doesNotMatch(changed.html, /name="consent"[^>]*checked/);
});

test('an unchanged revision and run keep explicit approval, and successful submission clears it', () => {
  const unchanged = form({ ...original, status: 'requalification' });
  unchanged.submit();
  assert.equal(unchanged.errors.length, 0);
  assert.equal(unchanged.sent.length, 1);
  assert.deepEqual(JSON.parse(unchanged.sent[0]!.body!), { revision: 'revision-a', previousRunId: 'run-a', workspaceId: 'synthetic-workspace', capUsd: '0.03', consent: true });
  assert.deepEqual(unchanged.cleared, [['', false]]);
});


test('the drawer joins declarations with authoritative serving status and marks both automatic reads passive', async () => {
  const sent: RequestSpec[] = [];
  const declarations = { customModels: [{ ...original, baseUrl: 'https://fixture.example.test/private-path', qualification: { status: 'enabled', runId: 'run-a' } }] };
  const row = await readCustomQualification(async (spec) => {
    sent.push(spec);
    return spec.url === '/control/compiled/custom-models' ? declarations
      : { customModels: [{ publicModelId: original.publicModelId, status: 'disabled', problem: { code: 'stale_qualification' } }] };
  }, original.publicModelId, new AbortController().signal);
  assert.deepEqual(sent.map((spec) => [spec.url, spec.method, spec.headers]), [
    ['/control/compiled/custom-models', 'GET', { 'X-TOKEDEX-Passive': '1' }],
    ['/control/v1/catalogue/custom-models', 'GET', { 'X-TOKEDEX-Passive': '1' }],
  ]);
  assert.equal(row?.status, 'requalification');
  assert.doesNotMatch(JSON.stringify(row), /private-path/);
});

test('qualification explains declared cost, temporary key and failures, and refuses unsupported hosts', () => {
  const declarations = { customModels: [{ ...original, baseUrl: original.origin, qualificationEstimateUsd: '0.032000000', qualification: { status: 'failed', runId: 'run-a', failure: 'interrupted' } }],
    qualificationUnavailableReason: 'Use local accounting or configure Postgres for configuration, access and spend together.' };
  const row = parseCustomModels(declarations, { customModels: [] })[0]!;
  const view = form(row);
  assert.match(view.html, /USD 0.032000000/);
  assert.match(view.html, /At most 4 native calls, up to 128 output tokens each/);
  assert.match(view.html, /only this model, expires within 5 minutes/);
  assert.match(view.html, /total budget equal to your entered cap/);
  assert.match(view.html, /not a guarantee of the vendor invoice/);
  assert.match(view.html, /gateway stopped before the run finished/);
  assert.match(view.html, /Qualification unavailable: new runs are disabled. Use local accounting/);
  assert.match(view.html, /<button[^>]*disabled=""[^>]*type="submit"/);
  const enabled = form({ ...original, status: 'served', qualification: { status: 'enabled' } });
  assert.match(enabled.html, /Passed. This exact revision is enabled/);
});

test('qualification shows every closed failure and check and places the estimate beside explicit cap choices', () => {
  for (const failure of qualificationFailures) for (const failedCheck of qualificationChecks) {
    const row = parseCustomModels({ customModels: [{ ...original, baseUrl: original.origin, qualification: { status: 'failed', runId: 'run-a', failure, failedCheck, body: 'private-body-sentinel', requestId: 'provider-id-sentinel' } }] }, {})[0]!;
    const view = form(row);
    assert.match(view.html, new RegExp(`${failure} · ${failedCheck}`));
    assert.doesNotMatch(JSON.stringify(row), /private-body-sentinel|provider-id-sentinel/);
  }
  const view = form({ ...original, qualificationEstimateUsd: '0.032000000' });
  assert.ok(view.html.indexOf('USD 0.032000000') < view.html.indexOf('name="capChoice"'));
  assert.match(view.html, /type="radio"[^>]*value="0\.10"/);
  for (const cap of ['0.50', '1', '5', '10']) assert.doesNotMatch(view.html, new RegExp(`type="radio"[^>]*value="${cap.replace('.', '\\.')}"`));
  assert.match(view.html, /at most USD 0\.10/);
  const unknown = form({ ...original, status: 'unknown' });
  assert.match(unknown.html, /<button[^>]*disabled=""[^>]*type="submit"/);
});
