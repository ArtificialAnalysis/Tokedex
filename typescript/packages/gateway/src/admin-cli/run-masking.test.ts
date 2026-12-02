// `tokedex-gateway <verb>` as a real process against a synthetic embedded
// store in a throwaway home: the masking of what the real operations print.
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { onTestFinished, test } from 'vitest';
import { runAdministration, type AdminIo } from './run.js';
import { PROVIDER_VALUE, home, storeEnv, seeded, gateway, errorCode, type Run } from './run.fixtures.js';

async function projectedOutput(args: readonly string[], env: Record<string, string>): Promise<Run> {
  let stdout = '';
  let stderr = '';
  const io = {
    env, stdin: Readable.from([]),
    stdout: { write: (text: string) => { stdout += text; return true; } },
    stderr: { write: (text: string) => { stderr += text; return true; } },
  } as unknown as AdminIo;
  const code = await runAdministration(args, io);
  return { code, stdout, stderr };
}

test('the real operations mask credential-shaped ids, binding names, previews and their own errors', async (t) => {
  const root = home();
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  const store = await seeded(root);
  const env = storeEnv(root, { TOKEDEX_STATE_DIR: dirname(store) });
  const strategyId = 'team-tokedex_ik_synthetic0strategy';
  const view = JSON.parse((await gateway(['model-group-strategies', 'list', '--json'], env)).stdout) as { data: { strategies: { metrics: string[] } } };
  const tree = join(root, 'tree.json');
  writeFileSync(tree, JSON.stringify({ language: 'strategy-tree.v1', strategy: { pipeline: [{ sort: [{ intelligence: 'desc' }] }] },
    facts: { intelligence: { metric: view.data.strategies.metrics[0] } }, maximumNativeAttempts: 1, fallbackEligibleFailureClasses: ['provider-unavailable'] }));
  const put = await gateway(['model-group-strategies', 'put', '--id', strategyId, '--body-file', tree, '--json'], env);
  assert.equal(put.code, 0, put.stderr);
  assert.deepEqual(JSON.parse(put.stdout).data, { strategy: { id: '█', outcome: 'created' }, preview: null });
  const bound = await gateway(['keys', 'set', '--name', 'team_tokedex_ik_synthetic0binding', '--value-stdin'], env, { input: PROVIDER_VALUE });
  assert.equal(bound.code, 0, bound.stderr);
  for (const args of [
    ...[['--json'], ['--json=strategies']].map((form) => ['model-group-strategies', 'list', ...form]),
    ...[['--json'], ['--json=bindings']].map((form) => ['keys', 'list', ...form]),
    ...[['--json'], ['--json=preview']].map((form) => ['model-groups', 'put', '--id', 'team-tokedex_ik_synthetic0group', '--body-file', join(root, 'absent.json'), '--dry-run', ...form]),
  ]) {
    // Exercise each output shape through the real command handler. The full
    // JSON forms, writes and error still exercise the built CLI subprocess.
    const result = await (args.at(-1) === '--json' ? gateway : projectedOutput)(args, env);
    assert.equal(result.code, 0, `${args.join(' ')}\n${result.stderr}`);
    assert.ok(result.stdout.includes('█'), args.join(' '));
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /tokedex_ik_synthetic0|TOKEDEX_IK_SYNTHETIC0|synthetic-provider-value/iu, args.join(' '));
  }
  // A stored field name the gateway echoes into its own load error.
  const saved = JSON.parse(readFileSync(store, 'utf8')) as { adminConfiguration: { aliases: Record<string, unknown> } };
  saved.adminConfiguration.aliases['modelGroupStrategies'] = { probe: { 'Bearer synthetic-bearer-store-55': 1 } };
  writeFileSync(store, JSON.stringify(saved));
  const refused = await gateway(['model-group-strategies', 'list', '--json'], env);
  assert.equal(refused.code, 7, refused.stderr);
  assert.equal(errorCode(refused), 'LOCAL_CONFIGURATION');
  assert.ok(refused.stderr.includes('█'));
  assert.doesNotMatch(`${refused.stdout}${refused.stderr}`, /synthetic-bearer-store-55/u);
});
