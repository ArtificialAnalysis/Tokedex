import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { localRegistry } from './npm-registry.fixtures.js';

const origin = 'http://127.0.0.1:4000';

// Never probe another listener, even if the test machine has its own gateway.
async function requireFreePort() {
  const probe = createServer();
  probe.listen(4000, '127.0.0.1');
  await once(probe, 'listening');
  await new Promise<void>((resolve) => probe.close(() => resolve()));
}

export async function assertPackedGatewayRuns(workspace: string, scratch: string, archives: string[], version: string) {
  const home = await realpath(scratch);
  const cwd = join(home, 'empty project');
  await mkdir(cwd);
  await requireFreePort();
  const registry = await localRegistry(archives, workspace);
  const keyPath = join(home, '.tokedex/master-key');
  const env = {
    HOME: home, PATH: [cwd, ...process.env.PATH!.split(':').filter((path) => !path.includes('node_modules'))].join(':'), TOKEDEX_MASTER_KEY: 'refuse-inherited-key',
    TOKEDEX_STATE_DIR: 'refuse-relative-path', TOKEDEX_DATABASE_URL: 'invalid',
  };
  let key: string | undefined;
  let token: string | undefined;
  try {
    // Give npx its own prefix as it can otherwise use a globally installed
    // executable even when HOME and cwd are fresh. Both npm clients use loopback.
    await writeFile(join(home, '.npmrc'), `registry=${registry.url}\nprefix=${home}/global\nfetch-retries=0\naudit=false\nupdate-notifier=false\n`);
    for (const directory of [home, cwd]) {
      await writeFile(join(directory, '.env'), 'TOKEDEX_MASTER_KEY=refuse-dotenv-key\n');
    }
    await writeFile(join(cwd, 'docker'), '#!/bin/sh\n: > "$HOME/probed-docker"\nexit 1\n', { mode: 0o700 });
    for (const restart of [false, true]) {
      await requireFreePort();
      const child = spawn('npx', ['--yes', ...(restart ? ['--offline'] : []), '@tokedex/cli', 'gateway', 'run'], {
        env, cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const closed = once(child, 'close');
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
      child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
      try {
        const deadline = Date.now() + 180_000;
        while (!output.includes(`Gateway is up at ${origin}.`)) {
          if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline) {
            assert.fail(`Packed npx launch failed before binding: ${output}`);
          }
          await delay(100);
        }
        if (!restart) {
          assert.ok(registry.downloads.includes(`@tokedex/cli@${version}`));
          assert.ok(registry.downloads.includes(`@tokedex/gateway@${version}`));
          registry.close();
        }
        assert.equal(output.includes('Installing @tokedex/gateway@'), !restart);
        assert.equal((await stat(keyPath)).mode & 0o777, 0o600);
        const current = (await readFile(keyPath, 'utf8')).trim();
        assert.ok(current.length >= 32);
        key ??= current;
        assert.ok(key === current);
        assert.equal((await fetch(`${origin}/readyz`)).status, 200);
        const page = await (await fetch(origin)).text();
        const script = /src="(\/_next\/static\/[^"]+\.js)"/u.exec(page)?.[1];
        assert.ok(script, 'dashboard must serve its real export');
        const asset = await fetch(origin + script);
        assert.equal(asset.status, 200);
        assert.ok((await asset.text()).length > 0);
        const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
        const release = await fetch(`${origin}/control/v1/release`, { headers });
        assert.equal(release.status, 200);
        assert.equal((await release.json() as { version: string }).version, version);
        if (!restart) {
          const created = await fetch(`${origin}/control/v1/inference-keys`, {
            method: 'POST', headers, body: JSON.stringify({ name: 'fixture', allowedModels: null }),
          });
          assert.ok(created.ok, `create API key: ${created.status}`);
          token = (await created.json() as { token: string }).token;
          assert.ok(token);
        }
        assert.equal((await fetch(`${origin}/v1/models`)).status, 401);
        const models = await fetch(`${origin}/v1/models`, { headers: { authorization: `Bearer ${token}` } });
        assert.equal(models.status, 200);
        assert.ok(Array.isArray((await models.json() as { data: unknown }).data));
      } finally {
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          process.kill(-child.pid, restart ? 'SIGTERM' : 'SIGINT');
        }
        await closed;
      }
      assert.ok(key && token && !output.includes(key) && !output.includes(token), 'logs must omit credentials');
      await assert.rejects(stat(join(home, 'probed-docker')), { code: 'ENOENT' });
    }
    await requireFreePort();
  } finally {
    registry.close();
  }
}
