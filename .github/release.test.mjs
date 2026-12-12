import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkTag, plan, publishRelease, requireExport, validate } from './release.mjs';
import { artifacts, verify } from './verify.mjs';

const stable = { version: '1.2.3', channel: 'stable', stable: '1.2.3' };
const candidate = { version: '1.2.4-rc.2', channel: 'prerelease', stable: '1.2.3' };
const push = { event: 'push', ref: 'refs/heads/main', badge: '1.2.3', image: '1.2.3' };
const previous = { ...stable, version: '1.2.2', stable: '1.2.2' };

test('a release merge waits for the operator, and only its matching tag can publish', () => {
  assert.deepEqual(plan(push), { tag: '', publish: false });
  assert.deepEqual(plan({ ...push, previous: stable, current: { ...stable } }), { tag: '', publish: false });
  for (const [before, current] of [[undefined, stable], [previous, stable], [stable, candidate]]) {
    const merge = { ...push, previous: before, current };
    const tag = 'v' + current.version;
    assert.deepEqual(plan(merge), { tag: '', publish: false, waiting: tag });
    assert.deepEqual(plan({ ...merge, ref: 'refs/tags/' + tag }), { tag, publish: true });
    assert.throws(() => plan({ ...merge, ref: 'refs/tags/v1.2.9' }), /matching version/);
    assert.throws(() => plan({ ...merge, ref: 'refs/heads/other' }), /matching version/);
  }
  for (const current of [stable, undefined]) {
    assert.throws(() => plan({ ...push, previous: current, current, ref: 'refs/tags/v1.2.3' }), /new release/);
  }
  assert.throws(() => plan({ ...push, previous: stable }), /delete/);
});

test('PRs and manual dispatches only rehearse', () => {
  assert.deepEqual(plan({ ...push, event: 'pull_request', current: candidate }), { tag: 'v1.2.4-rc.2', publish: false });
  assert.deepEqual(plan({ ...push, event: 'pull_request' }), { tag: 'v1.2.4-rc.1', publish: false });
  assert.deepEqual(plan({ ...push, event: 'workflow_dispatch', dryVersion: '1.3.0', previous, current: stable }),
    { tag: 'v1.3.0', publish: false });
  assert.deepEqual(plan({ ...push, event: 'workflow_dispatch', dryVersion: '1.2.5-rc.1', previous: candidate,
    current: { version: '1.2.4', stable: '1.2.4', channel: 'stable' }, badge: '1.2.4', image: '1.2.4' }),
  { tag: 'v1.2.5-rc.1', publish: false });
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

test('only the wheel and sdist count towards PyPI verification, including an RC built with uv', t => {
  const directory = mkdtempSync(join(tmpdir(), 'tokedex-wheel-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const names = ['tokedex-1.2.4rc2-py3-none-any.whl', 'tokedex-1.2.4rc2.tar.gz'];
  for (const file of [...names, '.gitignore']) writeFileSync(join(directory, file), file);
  const checks = artifacts('pypi', directory, 'v1.2.4-rc.2');
  assert.deepEqual(checks.map(a => a.name).sort(), names);
  for (const check of checks) {
    const file = { filename: check.name, digests: { sha256: createHash('sha256').update(check.name).digest('hex') } };
    assert.equal(check.url, 'https://pypi.org/pypi/tokedex/1.2.4rc2/json');
    assert.ok(check.matches(JSON.stringify({ urls: [file] })));
    assert.ok(!check.matches(JSON.stringify({ urls: [{ ...file, yanked: true }] })));
  }
  assert.throws(() => artifacts('pypi', directory, 'v1.2.4'), /wheel/);
});

test('only the local start writes the tag, and retries never promote a candidate to latest', () => {
  for (const current of [candidate, stable]) {
    const tag = 'v' + current.version;
    const sha = 'a'.repeat(40);
    const prerelease = current.channel === 'prerelease';
    let main = 'b'.repeat(40);
    let merged = false;
    let reserved = false;
    let released = false;
    const request = (...args) => {
      if (args.includes('--paginate')) {
        if (args[2].includes('/tags?')) return reserved ? tag + '\t' + sha : '';
        return released ? tag : '';
      }
      if (args[1].endsWith('/commits/main')) return main;
      if (args[1].endsWith('/pulls')) return JSON.stringify(!merged ? [] : [{ merged_at: 'now', merge_commit_sha: sha,
        base: { ref: 'main' }, head: { ref: 'export/aa-router', repo: { full_name: 'ArtificialAnalysis/Tokedex' } } }]);
      if (args[1].endsWith('/releases/latest')) return JSON.stringify({ tag_name: 'v1.2.3' });
      if (args.includes('POST')) {
        assert.ok(!reserved && args.includes('ref=refs/tags/' + tag) && args.includes('sha=' + sha));
        reserved = true;
      } else if (args[0] === 'release') {
        assert.ok(reserved && !released && args[2] === tag && args.includes('--verify-tag'));
        assert.equal(args.includes('--prerelease'), prerelease);
        assert.ok(args.includes(prerelease ? '--latest=false' : '--latest'));
        released = true;
      } else if (args[1].endsWith('/releases/tags/' + tag)) {
        assert.ok(released);
        return JSON.stringify({ prerelease, draft: false });
      } else assert.fail(args.join(' '));
    };
    const run = command => publishRelease(command, { current, tag, sha }, request);
    assert.throws(() => run('finish'), /Missing reserved/);
    assert.throws(() => run('start'), /merged export/);
    merged = true;
    assert.throws(() => run('start'), /main has changed/);
    main = sha;
    assert.match(run('preview'), /Would create/);
    assert.throws(() => run('verify'), /Missing reserved/);
    assert.equal(reserved, false);
    assert.match(run('start'), /Created/);
    assert.match(run('start'), /already exists/);
    merged = false;
    assert.throws(() => run('verify'), /merged export/);
    merged = true;
    run('verify');
    assert.equal(released, false);
    run('finish');
    run('finish');
    assert.ok(released);
  }
});
