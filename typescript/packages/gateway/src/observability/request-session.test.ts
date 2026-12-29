import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'vitest';
import { requestSessionOf, upstreamSessionId } from './request-context.js';

interface RecordedRequest {
  readonly task: 'a' | 'b' | null;
  readonly turn?: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>>;
}

const RECORDED = JSON.parse(readFileSync(new URL('./request-session.fixtures.json', import.meta.url), 'utf8')) as {
  readonly agents: Readonly<Record<string, { readonly requests: readonly RecordedRequest[] }>>;
};

function headers(values: Record<string, string>): (name: string) => string | undefined {
  return (name) => values[name];
}

describe('a request\'s session', () => {

  it('is one session per key and client id, never shared between keys', () => {
    const claude = headers({ 'x-claude-code-session-id': 'cc' });
    const first = requestSessionOf(claude, 'key_1');
    assert.equal(requestSessionOf(claude, 'key_1')?.id, first?.id);
    assert.notEqual(requestSessionOf(claude, 'key_2')?.id, first?.id);
    assert.match(first!.id, /^ses_[0-9a-f]{32}$/);
    // The same id from another source is another session.
    assert.notEqual(requestSessionOf(headers({ 'x-tokedex-trajectory-id': 'cc' }), 'key_1')?.id, first?.id);
  });

  it('is grouped by the session header each client sends, named by that client', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['x-opencode-session', 'opencode'],
      ['x-grok-session-id', 'grok-build'],
      ['x-vibe-session-id', 'mistral-vibe'],
      ['x-mirror-session-id', 'mirror'],
      ['agent-session-id', 'goose'],
      ['x-litellm-session-id', 'litellm'],
      ['helicone-session-id', 'helicone'],
      ['x-session-id', 'session-header'],
    ];
    for (const [name, source] of cases) {
      const session = requestSessionOf(headers({ [name]: ' client-id ' }), 'key_1');
      assert.deepEqual([session?.source, session?.clientTrajectoryId], [source, 'client-id'], name);
      assert.equal(requestSessionOf(headers({ [name]: 'client-id' }), 'key_1')?.id, session?.id, name);
    }
  });

  it('takes OpenCode\'s own header over the generic one it also sends', () => {
    const session = requestSessionOf(headers({ 'x-session-id': 'ses_parent', 'x-opencode-session': 'ses_parent' }), 'key_1');
    assert.equal(session?.source, 'opencode');
    assert.notEqual(session?.id, requestSessionOf(headers({ 'x-session-id': 'ses_parent' }), 'key_1')?.id);
  });

  it('is none without a namespace or a header', () => {
    assert.equal(requestSessionOf(headers({ 'x-claude-code-session-id': 'cc' }), undefined), undefined);
    assert.equal(requestSessionOf(headers({ 'x-other': 'cc' }), 'key_1'), undefined);
  });

  it('namespaces an overlong client id too, keeping the first 256 characters to search by', () => {
    const long = (end: string) => requestSessionOf(headers({ 'x-tokedex-trajectory-id': 'x'.repeat(300) + end }), 'key_1')!;
    assert.equal(long('a').clientTrajectoryId.length, 256);
    assert.notEqual(long('a').id, long('b').id, 'the id hashes all of it');
    assert.notEqual(long('a').id, requestSessionOf(headers({ 'x-tokedex-trajectory-id': 'x'.repeat(300) + 'a' }), 'key_2')!.id);
  });

  it('is one per recorded agent task: its turns share it, its next task and side requests do not', () => {
    const sources: Readonly<Record<string, string>> = {
      'claude-code': 'claude-code', codex: 'codex', opencode: 'opencode', 'grok-build': 'grok-build',
      'mistral-vibe': 'mistral-vibe', mirror: 'mirror', 'mirror chat': 'mirror', 'kimi-code': 'kimi-code',
      copilot: 'fingerprint', pi: 'fingerprint', 'deepseek-harness': 'fingerprint', cline: 'fingerprint',
    };
    assert.deepEqual(Object.keys(RECORDED.agents).sort(), Object.keys(sources).sort());
    for (const [agent, { requests }] of Object.entries(RECORDED.agents)) {
      const sessions = requests.map((request) => requestSessionOf((name) => request.headers[name], 'key_1', request.body));
      const ids = (task: 'a' | 'b', turn?: number) => new Set(sessions.filter((_, index) => requests[index]!.task === task
        && (turn === undefined || requests[index]!.turn === turn)).map((session) => session?.id));
      const [a] = ids('a');
      const [b] = ids('b');
      assert.ok(a !== undefined && b !== undefined && a !== b, agent);
      assert.deepEqual([...ids('a')], [a], `${agent}: every request of the task is in one session`);
      assert.deepEqual([...ids('b')], [b], `${agent}: the next task is one other session`);
      if (!['mirror', 'mirror chat', 'cline'].includes(agent)) assert.deepEqual([...ids('a', 2)], [a], `${agent}: the continued turn joins the session`);
      assert.ok(sessions.every((session, index) => requests[index]!.task !== null || session === undefined), `${agent}: a side request joins no session`);
      assert.ok(sessions.every((session, index) => requests[index]!.task === null || session?.source === sources[agent]), agent);
    }
  });

  it('reads Mirror\'s and Kimi Code\'s session from the request body, and no other client\'s', () => {
    const responses = { input: [{ role: 'user', content: 'task' }], prompt_cache_key: 'cache-key' };
    const messages = { messages: [{ role: 'user', content: 'task' }], metadata: { user_id: 'session_abc' } };
    assert.deepEqual(requestSessionOf(headers({ 'user-agent': 'mirror-cli' }), 'key_1', responses)?.clientTrajectoryId, 'cache-key');
    assert.deepEqual(requestSessionOf(headers({ 'user-agent': 'kimi-code-cli/2.9.1' }), 'key_1', responses)?.clientTrajectoryId, 'cache-key');
    assert.deepEqual(requestSessionOf(headers({ 'user-agent': 'kimi-code-cli/2.9.1' }), 'key_1', messages)?.source, 'kimi-code');
    assert.equal(requestSessionOf(headers({ 'user-agent': 'kimi-code-cli/2.9.1' }), 'key_1', { ...messages, metadata: { user_id: 'account' } }), undefined);
    assert.equal(requestSessionOf(headers({ 'user-agent': 'OpenAI/JS 5.20.1' }), 'key_1', responses), undefined);
    assert.equal(requestSessionOf(headers({ 'user-agent': 'claude-cli/2.1.337' }), 'key_1', messages), undefined);
  });

  it('groups a tagged agent that names no session by its conversation\'s opening', () => {
    const agent = { 'x-tokedex-tags': 'agent:fixture-agent' };
    const request = (system: string, user: string, later: readonly object[] = []) => ({
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }, ...later], tools: [{ type: 'function', function: { name: 'run' } }],
    });
    const first = requestSessionOf(headers(agent), 'key_1', request('system', 'task one'));
    assert.equal(first?.source, 'fingerprint');
    assert.equal(requestSessionOf(headers(agent), 'key_1', request('system', 'task one', [{ role: 'assistant', content: 'done' }, { role: 'user', content: 'more' }]))?.id, first?.id);
    assert.notEqual(requestSessionOf(headers(agent), 'key_1', request('system', 'task two'))?.id, first?.id);
    assert.notEqual(requestSessionOf(headers(agent), 'key_1', request('other system', 'task one'))?.id, first?.id);
    assert.notEqual(requestSessionOf(headers({ 'x-tokedex-tags': 'agent:other-agent' }), 'key_1', request('system', 'task one'))?.id, first?.id);
    assert.notEqual(requestSessionOf(headers(agent), 'key_2', request('system', 'task one'))?.id, first?.id);
    // A header the client names its session by wins, even when it is empty.
    assert.equal(requestSessionOf(headers({ ...agent, 'x-session-id': 'client-id' }), 'key_1', request('system', 'task one'))?.source, 'session-header');
    assert.equal(requestSessionOf(headers({ ...agent, 'x-grok-session-id': '' }), 'key_1', request('system', 'task one')), undefined);
    assert.equal(requestSessionOf(headers({}), 'key_1', request('system', 'task one')), undefined, 'untagged');
    assert.equal(requestSessionOf(headers(agent), 'key_1', { ...request('system', 'task one'), tools: [] }), undefined, 'no tools');
    assert.equal(requestSessionOf(headers(agent), 'key_1', { messages: [{ role: 'system', content: 'system' }], tools: [{ type: 'function' }] }), undefined, 'no user message');
  });

  it('is what a custom model\'s server is sent, or the conversation\'s opening when the client names none', async () => {
    const attribution = { userId: 'user_1', workspaceId: 'ws_1', principalKind: 'personal' } as const;
    const key = { keyId: 'key_1', attribution };
    const named = { 'x-session-id': 'client-id' };
    const body = (...content: string[]) => ({ messages: content.map((text) => ({ role: 'user', content: text })) });
    const sent = (values: Record<string, string>, request: unknown, by = key) => upstreamSessionId(headers(values), 'Bearer unused', by, request);
    assert.equal(await sent(named, body('one')), requestSessionOf(headers(named), ['key_1', 'user_1', 'ws_1'].join('\0'))?.id);
    const opening = await sent({}, body('one'));
    assert.match(opening!, /^ses_[0-9a-f]{32}$/);
    assert.equal(await sent({}, body('one', 'two')), opening);
    assert.equal(await sent({ 'x-grok-session-id': '' }, body('one')), opening, 'an empty session header names none');
    assert.notEqual(await sent({}, body('two')), opening);
    assert.notEqual(await sent({}, body('one'), { keyId: 'key_2', attribution }), opening);
    assert.equal(await sent({}, { messages: [] }), undefined);
    assert.equal(await sent({}, null), undefined);
  });

});
