import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkTag, plan, requireExport, validate } from './release.mjs';
import { verify } from './verify.mjs';

const stable = { version: '1.2.3', channel: 'stable', stable: '1.2.3' };
const candidate = { version: '1.2.4-rc.2', channel: 'prerelease', stable: '1.2.3' };
const push = { event: 'push', ref: 'refs/heads/main', badge: '1.2.3', image: '1.2.3' };
const previous = { ...stable, version: '1.2.2', stable: '1.2.2' };

test('only a new manifest on main requests publication', () => {
  assert.deepEqual(plan(push), { tag: '', publish: false });
  assert.deepEqual(plan({ ...push, previous, current: stable }), { tag: 'v1.2.3', publish: true });
  assert.deepEqual(plan({ ...push, previous: stable, current: { ...stable } }), { tag: '', publish: false });
  assert.deepEqual(plan({ ...push, previous: stable, current: candidate }), { tag: 'v1.2.4-rc.2', publish: true });
  assert.throws(() => plan({ ...push, previous: stable }), /delete/);
  assert.throws(() => plan({ ...push, ref: 'refs/heads/other', current: stable }), /main/);
});

test('PRs and manual dispatches only rehearse', () => {
  assert.deepEqual(plan({ ...push, event: 'pull_request', current: candidate }), { tag: 'v1.2.4-rc.2', publish: false });
  assert.deepEqual(plan({ ...push, event: 'pull_request' }), { tag: 'v1.2.4-rc.1', publish: false });
  assert.deepEqual(plan({ ...push, event: 'workflow_dispatch', dryVersion: '1.3.0', current: stable }),
    { tag: 'v1.3.0', publish: false });
});

test('rejects mismatched channels, pin drift, downgrades and invalid versions', () => {
  for (const version of ['v1.2.4', '1.2.4-rc', '1.02.4', '1.2.4-rc.01', '1.2.4-rc.1\n', '1.2.4+build', '1.2.4-dev.3']) {
    assert.throws(() => validate({ ...candidate, version }, '1.2.3', '1.2.3'));
  }
  assert.throws(() => plan({ ...push, previous: candidate, current: stable }), /progression/);
  assert.throws(() => plan({ ...push, current: { ...candidate, channel: 'stable' } }), /disagree/);
  assert.throws(() => plan({ ...push, current: candidate, image: candidate.version }), /disagree/);
  assert.throws(() => plan({ ...push, current: stable, badge: '1.2.2' }), /disagree/);
});

test('order RC numbers numerically, promote to stable once and resume only the same commit', () => {
  const tags = new Map([['v1.2.4-rc.2', 'abc']]);
  assert.equal(checkTag('v1.2.4-rc.2', tags, 'abc'), true);
  assert.equal(checkTag('v1.2.4-rc.10', tags, 'def'), false);
  assert.equal(checkTag('v1.2.4', tags, 'def'), false);
  assert.throws(() => checkTag('v1.2.4-rc.2', tags, 'def'), /elsewhere/);
  tags.set('v1.2.4', 'def');
  assert.throws(() => checkTag('v1.2.4-rc.3', tags, 'abc'), /newer/);
});

test('a direct push, unrelated PR, foreign fork or mismatched merge cannot reserve a tag', () => {
  const pr = { merged_at: 'now', merge_commit_sha: 'abc', base: { ref: 'main' },
    head: { ref: 'export/aa-router', repo: { full_name: 'ArtificialAnalysis/Tokedex' } } };
  requireExport([pr], 'abc');
  for (const invalid of [[], [{ ...pr, merged_at: null }], [{ ...pr, head: { ...pr.head, ref: 'other' } }],
    [{ ...pr, head: { ...pr.head, repo: { full_name: 'fork/Tokedex' } } }]]) {
    assert.throws(() => requireExport(invalid, 'abc'), /merged export/);
  }
  assert.throws(() => requireExport([pr], 'def'), /merged export/);
});

test('registry lag retries only missing artifacts, and persistent mismatch blocks promotion', async () => {
  const items = ['a', 'b'].map(name => ({ name, url: name, matches: value => value === name }));
  const calls = [];
  await verify(items, async url => {
    calls.push(url);
    return new Response(calls.length === 2 ? 'wrong' : url);
  }, async () => {});
  assert.deepEqual(calls, ['a', 'b', 'b']);
  await assert.rejects(verify(items, async () => new Response('wrong'), async () => {}), /a, b/);
});
