import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import type { StoreState } from '../config/store-state.js';
import { dispatchVerb } from '../control-plane/cli-verbs.js';
import { testEnv } from '../test-env.fixtures.js';
import { initializeAdminState } from './admin-lifecycle.js';
import { defaultTestAuthority } from './installed-authority.fixtures.js';

const ENV = testEnv();
const installed = defaultTestAuthority();
const TEAM = JSON.stringify({
  strategy: { reviewed: { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' } },
  members: [
    { sourceGroupIds: { 'openai.chat-completions': 'openai-fixture-openai-chat-none-tools-chat' } },
    { sourceGroupIds: { 'openai.chat-completions': 'openai-chat-fixture-anthropic-manual-budget' } },
  ],
  maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['rate-limited'], enabled: true, listed: true,
});

function initial(): StoreState {
  return initializeAdminState({
    config: {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
  }, installed);
}

const run = (state: StoreState, ...argv: string[]) => dispatchVerb(state, argv, installed);


describe('CLI verbs: ModelGroups and addresses', () => {

  it('refuses what the routes refuse, with the same messages', async () => {
    const cases: Array<[string[], RegExp]> = [
      [['model-groups', 'put', '--id', 'team', '--json', '{'], /--json must be a JSON ModelGroup object/],
      [['model-groups', 'put', '--id', 'team'], /model-groups put requires --json/],
      [['model-groups', 'put', '--id', 'team', '--json', TEAM.replace('"maxRequestNativeAttempts":2', '"maxRequestNativeAttempts":0')], /maxRequestNativeAttempts/],
      [['model-groups', 'edit', '--id', 'fast-group', '--listed', 'false'], /no reviewed ModelGroup "fast-group"/],
      [['model-groups', 'edit', '--id', 'fast-group', '--listed', 'maybe'], /--listed takes true or false/],
      [['addresses', 'set', '--client-dialect', 'openai.chat-completions', '--address', 'x', '--group', 'a', '--release'], /exactly one of --group, --model-group or --release/],
      [['addresses', 'set', '--client-dialect', 'openai.chat-completions', '--address', 'x', '--model-group', 'missing'], /ModelGroup "missing"/],
      [['addresses', 'set', '--client-dialect', 'openai.chat-completions', '--address', 'x', '--bogus', 'y'], /addresses set: Unknown option '--bogus'/],
    ];
    for (const [argv, message] of cases) await assert.rejects(run(initial(), ...argv), message, argv.join(' '));
  });
});
