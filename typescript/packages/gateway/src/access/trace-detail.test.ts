// Trace detail admits `traces.read` or `usage.read`, but captured prompts and
// responses are for install-scope `traces.read` alone, the one content-bearing
// read. The presets that read usage without traces (viewer, auditor, finance,
// key manager) read the same trace with every captured field left out, as if
// the server captured nothing.

import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { conformanceCalls } from '@tokedex/ports/conformance';
import { PERMISSION_REGISTRY, presetPermissionNames, type GrantStatement } from './contract/index.js';
import { bearer, accessHarness, mintManagementKey, type AccessHarness } from './control-plane.fixtures.js';

// The conformance trace whose one call captured a request, an error message
// and an event's data.
const CAPTURED_TRACE = 't2';

interface CallDetail {
  readonly request?: unknown;
  readonly response?: unknown;
  readonly error: { readonly message?: string } | null;
}

interface TraceDetail {
  readonly id: string;
  readonly calls: readonly CallDetail[];
  readonly events: readonly { readonly data?: unknown }[];
}

/** Which captured fields a detail carries; empty when it carries none. */
function capturedFields(detail: TraceDetail): readonly string[] {
  const fields = new Set<string>();
  for (const call of detail.calls) {
    if ('request' in call) fields.add('request');
    if ('response' in call) fields.add('response');
    if (call.error?.message !== undefined) fields.add('error.message');
  }
  for (const event of detail.events) if ('data' in event) fields.add('event.data');
  return [...fields].sort();
}

describe('trace detail: captured text is for install-scope traces.read alone', () => {
  let harness: AccessHarness;

  beforeAll(async () => {
    harness = await accessHarness({ captureText: true });
    await harness.traces.recordBatch(conformanceCalls());
  });

  afterAll(async () => {
    await harness.close();
  });

  async function detail(headers: Record<string, string>): Promise<{ readonly status: number; readonly body: TraceDetail }> {
    const response = await harness.request(`/observability/v1/traces/${CAPTURED_TRACE}`, { headers });
    return { status: response.status, body: (await response.json()) as TraceDetail };
  }

  function preset(id: string, scope: GrantStatement['scope'] = {}): readonly GrantStatement[] {
    return [{ permissions: [...presetPermissionNames(PERMISSION_REGISTRY.presets.get(id)!)], scope }];
  }


  for (const id of ['viewer', 'auditor', 'finance', 'key-manager']) {
    it(`serves the ${id} preset the trace without its captured text`, async () => {
      const permissions = preset(id)[0]!.permissions;
      assert.ok(permissions.includes('usage.read') && !permissions.includes('traces.read'), `sanity: ${id} reads usage, not traces`);
      const { token } = await mintManagementKey(harness, preset(id));
      const read = await detail(bearer(token));
      assert.equal(read.status, 200, 'usage.read reaches the detail');
      assert.equal(read.body.id, CAPTURED_TRACE);
      assert.equal(read.body.calls.length, 1);
      assert.deepEqual(capturedFields(read.body), []);
      // An install-wide usage.read reads every call already, so it lists their traces too, never their text.
      const list = await harness.request('/observability/v1/traces', { headers: bearer(token) });
      assert.equal(list.status, 200);
      assert.equal(JSON.stringify(await list.json()).includes('"request"'), false);
    });
  }

  it('shows no text to traces.read held only inside a scope, whatever else admits it', async () => {
    const scope = { workspaceIds: ['ws_default'] };
    const scoped = await mintManagementKey(harness, [{ permissions: ['traces.read'], scope }]);
    assert.equal((await detail(bearer(scoped.token))).status, 404, 'an install-level trace is outside the scope');
    const mixed = await mintManagementKey(harness, [{ permissions: ['traces.read'], scope }, { permissions: ['usage.read'], scope: {} }]);
    const read = await detail(bearer(mixed.token));
    assert.equal(read.status, 200);
    assert.deepEqual(capturedFields(read.body), []);
  });

  it('refuses a principal that reads neither, naming the first permission it lacks', async () => {
    const { token } = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
    const refused = await harness.request(`/observability/v1/traces/${CAPTURED_TRACE}`, { headers: bearer(token) });
    assert.equal(refused.status, 403);
    assert.equal(((await refused.json()) as { error: { permission?: string } }).error.permission, 'traces.read');
  });
});
