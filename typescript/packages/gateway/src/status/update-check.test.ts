import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { createUpdateChecker, predecessorsAt as predecessors, type UpdateCheckerOptions } from './update-check.js';

const LATEST = 'https://api.github.com/repos/ArtificialAnalysis/Tokedex/releases/latest';

/** GitHub as a table of URLs; anything else, or a missing row, is a network failure. */
function github(rows: Record<string, unknown>): { fetch: typeof fetch; asked: string[]; sent: unknown[] } {
  const asked: string[] = [];
  const sent: unknown[] = [];
  return {
    asked,
    sent,
    fetch: async (input, init) => {
      const url = String(input);
      asked.push(url);
      sent.push(init?.headers);
      if (!(url in rows)) throw new TypeError('fetch failed');
      const body = rows[url];
      return typeof body === 'number' ? new Response('{}', { status: body }) : Response.json(body);
    },
  };
}

function checker(version: string, rows: Record<string, unknown>, extra: Partial<UpdateCheckerOptions> = {}) {
  const net = github(rows);
  const logs: string[] = [];
  const update = createUpdateChecker({
    version, storedRevision: () => 'sha256:mine', env: {}, log: (line) => logs.push(line), fetch: net.fetch, now: () => 1_000, ...extra,
  });
  return { update, asked: net.asked, sent: net.sent, logs };
}

describe('the daily update check', () => {
  it('finds a newer stable release, says whether its catalogue upgrades ours, and says nothing when there is none or GitHub cannot be reached', async () => {
    const known = checker('0.1.3', { [LATEST]: { tag_name: 'v0.2.0' }, [predecessors('v0.2.0')]: { target: 'sha256:new', predecessors: [{ digest: 'sha256:mine' }] } });
    await known.update.check();
    assert.deepEqual(known.update.read(), { state: 'available', latest: '0.2.0', url: 'https://github.com/ArtificialAnalysis/Tokedex/releases/tag/v0.2.0', checkedAt: 1_000, catalogue: 'known' });
    assert.equal(known.update.header(), 'latest="0.2.0", url="https://github.com/ArtificialAnalysis/Tokedex/releases/tag/v0.2.0", catalogue=?1');
    // Nothing about this gateway goes with either request: no version, id or digest.
    assert.deepEqual(known.sent, [
      { Accept: 'application/vnd.github+json', 'User-Agent': 'tokedex-gateway' },
      { Accept: 'application/json', 'User-Agent': 'tokedex-gateway' },
    ]);

    // The stored catalogue is the new release's own: nothing to upgrade.
    const same = checker('0.1.3', { [LATEST]: { tag_name: 'v0.2.0' }, [predecessors('v0.2.0')]: { target: 'sha256:mine', predecessors: [] } });
    await same.update.check();
    assert.equal(same.update.read().catalogue, 'known');

    // Not a known path, or the file cannot be read: check the catalogue first.
    const unlisted = checker('0.1.3', { [LATEST]: { tag_name: 'v0.2.0' }, [predecessors('v0.2.0')]: { target: 'sha256:new', predecessors: [{ digest: 'sha256:other' }] } });
    await unlisted.update.check();
    assert.equal(unlisted.update.read().catalogue, 'check');
    assert.match(unlisted.update.header()!, /catalogue=\?0$/u);

    // A prerelease of the same number is older than the release.
    const rc = checker('0.2.0-rc.1', { [LATEST]: { tag_name: 'v0.2.0' } });
    await rc.update.check();
    assert.equal(rc.update.read().state, 'available');

    const current = checker('0.2.0', { [LATEST]: { tag_name: 'v0.2.0' } });
    await current.update.check();
    assert.equal(current.update.read().state, 'current');
    assert.equal(current.update.header(), undefined);
    assert.deepEqual(current.asked, [LATEST]);

    // A tag that is not a stable vX.Y.Z counts for nothing.
    const odd = checker('0.1.3', { [LATEST]: { tag_name: 'nightly' } });
    await odd.update.check();
    assert.equal(odd.update.read().state, 'unknown');

    // Air-gapped: no answer, no header, and one log line that names the switch.
    const offline = checker('0.1.3', {});
    await offline.update.check();
    await offline.update.check();
    assert.deepEqual(offline.update.read(), { state: 'unknown', latest: null, url: null, checkedAt: null, catalogue: null });
    assert.equal(offline.update.header(), undefined);
    assert.equal(offline.logs.length, 1);
    assert.match(offline.logs[0]!, /TOKEDEX_UPDATE_CHECK=off/u);
  });

  it('judges the catalogue change against the catalogue served now, not the one served at the check', async () => {
    let served = 'sha256:mine';
    const run = checker('0.1.3', { [LATEST]: { tag_name: 'v0.2.0' }, [predecessors('v0.2.0')]: { target: 'sha256:new', predecessors: [{ digest: 'sha256:mine' }] } }, { storedRevision: () => served });
    await run.update.check();
    assert.equal(run.update.read().catalogue, 'known');
    served = 'sha256:other';
    assert.equal(run.update.read().catalogue, 'check');
    assert.match(run.update.header()!, /catalogue=\?0$/u);
  });

  it('asks nothing when turned off or when this build is not a release', async () => {
    for (const [version, env, state] of [
      ['0.1.3', { TOKEDEX_UPDATE_CHECK: 'off' }, 'off'],
      ['0.1.3', { TOKEDEX_UPDATE_CHECK: 'maybe' }, 'off'],
      ['source', {}, 'source'],
    ] as const) {
      const run = checker(version, { [LATEST]: { tag_name: 'v9.0.0' } }, { env });
      run.update.start();
      await run.update.check();
      run.update.stop();
      assert.deepEqual([run.update.read().state, run.asked], [state, []], `${version} ${JSON.stringify(env)}`);
    }
  });
});
