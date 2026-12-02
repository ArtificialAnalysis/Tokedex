import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { ROOT_ENV, TEST_VERIFIER_ROOT } from '../test-env.fixtures.js';
import { VERIFIER_ROOT_DIR_ENV, VERIFIER_ROOT_ENV } from '../auth/verifier-root.js';

const CLI_ENTRY = fileURLToPath(new URL('../cli.ts', import.meta.url));
const MASTER = 'compiled-config-cli-master';

describe('shipped CLI: --config with a compiled file', () => {
  it('refuses to start without a supplied verifier root, and mints none', async () => {
    const home = await mkdtemp(join(tmpdir(), 'aa-gw-compiled-config-rootless-'));
    try {
      const configPath = join(home, 'gateway.json');
      await writeFile(configPath, JSON.stringify({
        schemaVersion: 'compiled-gateway-config.v2',
        server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ROOT_ENV) },
      }));
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
      for (const name of [VERIFIER_ROOT_ENV, VERIFIER_ROOT_DIR_ENV]) delete env[name];
      const child = spawn(process.execPath, ['--import', 'tsx', CLI_ENTRY, '--config', configPath], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
      child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
      const [code] = await once(child, 'exit') as [number | null];
      assert.equal(code, 1, output);
      assert.match(output, /requires TOKEDEX_VERIFIER_ROOT, or TOKEDEX_VERIFIER_ROOT_DIR/);
      assert.deepEqual(await readdir(home), ['gateway.json'], 'no verifier root was minted');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('boots the compiled data plane read-only and writes no local state', async () => {
    const home = await mkdtemp(join(tmpdir(), 'aa-gw-compiled-config-home-'));
    const configDir = await mkdtemp(join(tmpdir(), 'aa-gw-compiled-config-'));
    try {
      const configPath = join(configDir, 'gateway.yaml');
      await writeFile(configPath, [
        'schemaVersion: compiled-gateway-config.v2',
        'server:',
        '  port: 0',
        `  masterKeyVerifier: "${computeMasterKeyVerifier(MASTER, ROOT_ENV)}"`,
        'aliases:',
        '  addresses:',
        '    openai.chat-completions:',
        '      team-sol: { target: { sourceGroupId: openai-gpt-5-6-sol-chat }, replaces: null }',
      ].join('\n'));
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, [VERIFIER_ROOT_ENV]: TEST_VERIFIER_ROOT, OPENAI_API_KEY: 'compiled-config-cli-placeholder' };
      for (const name of ['TOKEDEX_DATABASE_URL', 'TOKEDEX_REDIS_URL', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_AI_API_KEY']) delete env[name];
      const child = spawn(process.execPath, ['--import', 'tsx', CLI_ENTRY, '--config', configPath], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
      child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
      try {
        const port = await new Promise<number>((resolve, reject) => {
          const deadline = setTimeout(() => reject(new Error(`the CLI did not listen:\n${output}`)), 60_000);
          const check = () => {
            const match = /listening on http:\/\/\S+:(\d+) \(reviewed catalogue, declarative config, read-only\)/.exec(output);
            if (match !== null) { clearTimeout(deadline); resolve(Number(match[1])); }
          };
          child.stdout.on('data', check);
          child.on('exit', () => { clearTimeout(deadline); reject(new Error(`the CLI exited before listening:\n${output}`)); });
        });
        const base = `http://127.0.0.1:${port}`;
        const headers = { authorization: `Bearer ${MASTER}` };
        const models = (await (await fetch(`${base}/v1/models`, { headers })).json()) as { data: Array<{ id: string }> };
        const ids = models.data.map((model) => model.id);
        assert.ok(ids.includes('openai/gpt-5.6-sol') && ids.includes('team-sol'), ids.join(', '));
        assert.ok(!ids.some((id) => id.startsWith('anthropic/')), 'a Group whose credential is unset stays out of discovery');
        assert.equal((await fetch(`${base}/control/status`, { headers })).status, 404);
      } finally {
        if (child.exitCode === null) {
          child.kill('SIGTERM');
          await once(child, 'exit');
        }
      }
      assert.deepEqual(await readdir(home), [], 'a declarative compiled boot keeps no local state');
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(configDir, { recursive: true, force: true });
    }
  });
});
