import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { requestSessionOf } from './request-context.js';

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

});
