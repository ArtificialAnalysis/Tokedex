import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { describe, it, vi } from 'vitest';
import { run } from './main.js';

const bearer = 'tokedex_mk_synthetic-staged-change-bearer';
const STAGED_ID = 'stg_SYNTHETICstagedChange0';
const STAGE = '/control/v1/staged-changes';

interface Received { readonly method: string; readonly path: string; readonly body: unknown }
interface Reply { readonly status: number; readonly body: unknown }
type Read = Reply | (() => Reply);

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text === '' ? null : JSON.parse(text) as unknown;
}

const WORKSPACE = '/control/v1/workspaces/ws_synthetic';

/**
 * A gateway that answers a stage with `staged`, each read of the change with the next of `reads` (the last repeats), a
 * read of the workspace with `workspace`, and any other request with `other`.
 */
async function gateway(reads: readonly Read[], staged: Reply | ((origin: string) => Reply) = (origin) => ({ status: 201, body: {
  object: 'staged_change', id: STAGED_ID, userCode: 'WDJB-MJHT', approvalUrl: `${origin}/approve`, expiresAt: '2099-01-01T00:00:00.000Z', expiresIn: 600,
} }), workspace: Reply = { status: 200, body: { object: 'workspace', idpBindings: [] } }, other: Reply = { status: 404, body: { error: { code: 'not_found' } } }) {
  const received: Received[] = [];
  let origin = '';
  let read = 0;
  const server = createServer((request, response) => {
    void (async () => {
      const body = await readBody(request);
      const path = request.url ?? '';
      received.push({ method: request.method ?? '', path, body });
      const send = ({ status, body: value }: Reply) => {
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(value));
      };
      if (request.method === 'POST' && path === STAGE) return send(typeof staged === 'function' ? staged(origin) : staged);
      if (path === `${STAGE}/${STAGED_ID}`) {
        const next = reads[Math.min(read++, reads.length - 1)]!;
        return send(typeof next === 'function' ? next() : next);
      }
      if (request.method === 'GET' && path === WORKSPACE) return send(workspace);
      return send(other);
    })();
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  origin = `http://127.0.0.1:${address.port}`;
  return {
    origin, received,
    env: { TOKEDEX_HOST: origin, TOKEDEX_TOKEN: bearer, HOME: '/nonexistent', XDG_CONFIG_HOME: '/nonexistent' },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    },
  };
}

const state = (value: string, extra: Record<string, unknown> = {}): Reply => ({ status: 200, body: { object: 'staged_change', id: STAGED_ID, state: value, ...extra } });

async function invoke(args: readonly string[], env: Readonly<Record<string, string | undefined>>) {
  let stdout = ''; let stderr = '';
  const code = await run(args, { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } }, env);
  return { code, stdout, stderr };
}
const errorOf = (result: { stderr: string }) => (JSON.parse(result.stderr.trimEnd().split('\n').at(-1)!) as { error: { code: string; hint: string; fix: string } }).error;
const dataOf = (result: { code: number; stdout: string; stderr: string }) => {
  assert.equal(result.code, 0, result.stderr);
  return (JSON.parse(result.stdout) as { data: Record<string, unknown> }).data;
};

const add = ['workspaces', 'idp-bindings', 'add', '--id', 'ws_synthetic', '--provider', 'idp_synthetic', '--group', 'engineering', '--role', 'developer', '--no-browser', '--json'];

describe.concurrent('staged identity-provider binding changes', () => {
  it('stages a batch of one, prints the page and the code apart, and waits until it is applied', async () => {
    const g = await gateway([state('pending'), state('applied')]);
    try {
      const result = await invoke([...add, '--budget', '{"window":"month","limit":"50.00"}'], g.env);
      const data = dataOf(result);
      assert.deepEqual(data.stagedChange, { id: STAGED_ID, state: 'applied', errorCode: null });
      assert.deepEqual(data.approval, { url: `${g.origin}/approve`, userCode: 'WDJB-MJHT', expiresAt: '2099-01-01T00:00:00.000Z' });
      assert.deepEqual(g.received[0], { method: 'POST', path: STAGE, body: { op: 'idp_bindings', edits: [
        { workspaceId: 'ws_synthetic', add: [{ providerId: 'idp_synthetic', group: 'engineering', role: 'developer', budget: { window: 'month', limit: '50.00' } }] },
      ] } });
      assert.deepEqual(g.received.slice(1).map((request) => `${request.method} ${request.path}`), [`GET ${STAGE}/${STAGED_ID}`, `GET ${STAGE}/${STAGED_ID}`]);
      const lines = result.stderr.split('\n');
      assert.ok(lines.includes(`Open ${g.origin}/approve`), result.stderr);
      assert.ok(lines.includes('Enter this code in the browser: WDJB-MJHT'), result.stderr);
      assert.match(result.stderr, /Only enter a code that your own terminal shows you/u);
      assert.match(result.stderr, new RegExp(`^Staged ${STAGED_ID}\\. Waiting for approval`, 'mu'), 'the id, before the wait, for a wait that is stopped');
    } finally { await g.close(); }
  });

  it('returns once staged with --no-wait, and reads nothing more', async () => {
    const g = await gateway([state('applied')]);
    try {
      const data = dataOf(await invoke(['workspaces', 'idp-bindings', 'remove', '--id', 'ws_synthetic', '--provider', 'idp_synthetic', '--group', 'engineering', '--no-browser', '--no-wait', '--json'], g.env));
      assert.deepEqual(data.stagedChange, { id: STAGED_ID, state: 'pending', errorCode: null });
      assert.deepEqual(g.received.map((request) => request.body), [{ op: 'idp_bindings', edits: [{ workspaceId: 'ws_synthetic', remove: [{ providerId: 'idp_synthetic', group: 'engineering' }] }] }]);
    } finally { await g.close(); }
  });

  it('previews a dry run without a request, a profile or a credential', async () => {
    const g = await gateway([state('applied')]);
    try {
      const { TOKEDEX_TOKEN: _token, ...env } = g.env;
      const data = dataOf(await invoke(['workspaces', 'idp-bindings', 'set', '--id', 'ws_synthetic', '--bindings', '[]', '--dry-run', '--json'], { ...env, XDG_CONFIG_HOME: '/nonexistent/unreadable' }));
      assert.equal(data.stagedChange, null);
      const preview = data.preview as { applied: boolean; request: Record<string, unknown> };
      assert.equal(preview.applied, false);
      assert.deepEqual(preview.request.body, { op: 'idp_bindings', edits: [{ workspaceId: 'ws_synthetic', bindings: [] }] });
      assert.equal(g.received.length, 0);
    } finally { await g.close(); }
  });

  it('exits 6 when a workspace moved, 4 when denied, and 7 with workspaces show when the outcome is still unknown when the wait ends', async () => {
    for (const [ending, exit, code] of [['stale', 6, 'STAGED_CHANGE_STALE'], ['denied', 4, 'STAGED_CHANGE_DENIED'], ['unknown', 7, 'STAGED_CHANGE_UNKNOWN']] as const) {
      const g = await gateway([state(ending)]);
      try {
        const result = await invoke(['staged-changes', 'wait', '--id', STAGED_ID, '--max-wait', '1', '--json'], g.env);
        assert.equal(result.code, exit, result.stderr);
        assert.equal(result.stdout, '');
        assert.equal(errorOf(result).code, code);
        if (ending === 'unknown') assert.match(errorOf(result).fix, /workspaces show/u);
      } finally { await g.close(); }
    }
  });

  it('reads an unknown outcome again, and exits 0 when a late commit applied it', async () => {
    const g = await gateway([state('unknown'), state('applied')]);
    try {
      assert.deepEqual(dataOf(await invoke(['staged-changes', 'wait', '--id', STAGED_ID, '--json'], g.env)).stagedChange, { id: STAGED_ID, state: 'applied', errorCode: null });
    } finally { await g.close(); }
  });

  it('stops reading a lasting unknown outcome after about 30 seconds, not for the whole wait', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const later = (): Reply => { vi.setSystemTime(Date.now() + 31_000); return state('unknown'); };
    const g = await gateway([state('unknown'), later, state('applied')]);
    try {
      const result = await invoke(['staged-changes', 'wait', '--id', STAGED_ID, '--json'], g.env);
      assert.equal(result.code, 7, result.stderr);
      assert.equal(errorOf(result).code, 'STAGED_CHANGE_UNKNOWN');
      assert.equal(g.received.length, 2, 'no read after the 30 seconds');
    } finally {
      vi.useRealTimers();
      await g.close();
    }
  });

  it('claims no outcome when staged-changes wait finds no change, and reads one gone during the stage\'s own wait, past an outage, as expired', async () => {
    const g = await gateway([{ status: 404, body: { error: { code: 'not_found' } } }]);
    try {
      const result = await invoke(['staged-changes', 'wait', '--id', STAGED_ID, '--json'], g.env);
      assert.equal(result.code, 5, result.stderr);
      assert.equal(errorOf(result).code, 'STAGED_CHANGE_NOT_FOUND');
      assert.doesNotMatch(errorOf(result).hint, /Nothing was applied/u);
    } finally { await g.close(); }
    const gone = await gateway([{ status: 503, body: { error: { code: 'unavailable' } } }, { status: 404, body: { error: { code: 'not_found' } } }]);
    try {
      const result = await invoke(add, gone.env);
      assert.equal(result.code, 6, result.stderr);
      assert.equal(errorOf(result).code, 'STAGED_CHANGE_EXPIRED');
    } finally { await gone.close(); }
  });

  it('cancels a change, and refuses a cancel reply in any other state', async () => {
    for (const [reply, exit] of [['cancelled', 0], ['applied', 1]] as const) {
      const g = await gateway([state(reply)]);
      try {
        const result = await invoke(['staged-changes', 'cancel', '--id', STAGED_ID, '--json'], g.env);
        assert.equal(result.code, exit, result.stderr);
        if (exit === 0) assert.deepEqual(dataOf(result).stagedChange, { id: STAGED_ID, state: 'cancelled', errorCode: null });
        else assert.equal(errorOf(result).code, 'CHANGE_APPLIED_RESPONSE_INVALID');
        assert.deepEqual(g.received.map((request) => `${request.method} ${request.path}`), [`DELETE ${STAGE}/${STAGED_ID}`]);
      } finally { await g.close(); }
    }
  });

  it('keeps a group\'s budget on an add without --budget, and removes it only with --no-budget', async () => {
    const budget = { window: 'month', limit: '50.00' };
    const g = await gateway([state('applied')], undefined, { status: 200, body: { object: 'workspace', idpBindings: [
      { providerId: 'idp_other', group: 'engineering', role: 'viewer', budget: { window: 'day', limit: '5.00' } },
      { providerId: 'idp_synthetic', group: 'engineering', role: 'admin', budget },
    ] } });
    try {
      const lower = ['workspaces', 'idp-bindings', 'add', '--id', 'ws_synthetic', '--provider', 'idp_synthetic', '--group', 'engineering', '--role', 'viewer', '--no-browser', '--no-wait', '--json'];
      dataOf(await invoke(lower, g.env));
      dataOf(await invoke([...lower, '--no-budget'], g.env));
      const stages = g.received.filter((request) => request.method === 'POST').map((request) => ((request.body as { edits: { add: unknown[] }[] }).edits[0]!.add[0]));
      assert.deepEqual(stages, [{ providerId: 'idp_synthetic', group: 'engineering', role: 'viewer', budget }, { providerId: 'idp_synthetic', group: 'engineering', role: 'viewer' }], 'the budget of the same group under the same provider');
      assert.equal(g.received.filter((request) => request.path === WORKSPACE).length, 1, '--no-budget reads nothing');
    } finally { await g.close(); }
  });

  it('stages nothing when the workspace reply holds no bindings to keep a budget from', async () => {
    const g = await gateway([state('applied')], undefined, { status: 200, body: { object: 'workspace' } });
    try {
      const result = await invoke(add, g.env);
      assert.equal(result.code, 2, result.stderr);
      assert.match(errorOf(result).fix, /--budget/u);
      assert.deepEqual(g.received.filter((request) => request.method === 'POST'), []);
    } finally { await g.close(); }
  });

  it('says why the gateway refused an edit, and names the edit', async () => {
    for (const [status, gatewayCode, param, exit, code] of [[403, 'permission_denied', 'edits[0]', 4, 'STAGED_EDIT_ADMIN'], [403, 'grant_not_permitted', 'edits[0]', 4, 'STAGED_EDIT_NOT_PERMITTED'],
      [409, 'no_change', 'edits[0].remove[0]', 6, 'NO_CHANGE']] as const) {
      const g = await gateway([], { status, body: { error: { code: gatewayCode, param, message: 'synthetic' } } });
      try {
        const result = await invoke(add, g.env);
        assert.equal(result.code, exit, result.stderr);
        assert.equal(errorOf(result).code, code);
        assert.match(`${errorOf(result).hint} ${errorOf(result).fix}`, new RegExp(param.replaceAll(/[[\].]/gu, '\\$&'), 'u'));
      } finally { await g.close(); }
    }
  });

  it('maps rate_limited to the staging text only for the stage request', async () => {
    const g = await gateway([], undefined, undefined, { status: 429, body: { error: { code: 'rate_limited' } } });
    try {
      const result = await invoke(['workspaces', 'list', '--json'], g.env);
      assert.equal(result.code, 7, result.stderr);
      assert.equal(errorOf(result).code, 'GATEWAY_UNAVAILABLE');
    } finally { await g.close(); }
  });

  it('masks the staged change\'s gateway values, and prints its state as validated', async () => {
    const g = await gateway([state('applied')], (origin) => ({ status: 201, body: {
      object: 'staged_change', id: STAGED_ID, userCode: 'WDJB-MJHT', approvalUrl: `${origin}/approve`, expiresAt: `until ${bearer}`, expiresIn: 600,
    } }));
    try {
      const result = await invoke(add, g.env);
      const data = dataOf(result);
      assert.deepEqual(data.approval, { url: `${g.origin}/approve`, userCode: 'WDJB-MJHT', expiresAt: '█' });
      assert.deepEqual(data.stagedChange, { id: STAGED_ID, state: 'applied', errorCode: null });
      assert.doesNotMatch(result.stdout + result.stderr, new RegExp(bearer, 'u'));
    } finally { await g.close(); }
  });

  it('names the gateway\'s staging refusals', async () => {
    for (const [status, gatewayCode, exit, code] of [[409, 'no_change', 6, 'NO_CHANGE'], [409, 'staged_change_stale', 6, 'STAGED_CHANGE_STALE'],
      [429, 'rate_limited', 7, 'RATE_LIMITED'], [429, 'too_many_staged_changes', 7, 'TOO_MANY_STAGED_CHANGES'], [400, 'batch_too_large', 2, 'BATCH_TOO_LARGE']] as const) {
      const g = await gateway([], { status, body: { error: { code: gatewayCode, message: 'synthetic' } } });
      try {
        const result = await invoke(add, g.env);
        assert.equal(result.code, exit, result.stderr);
        assert.equal(errorOf(result).code, code);
      } finally { await g.close(); }
    }
  });
});
