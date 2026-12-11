import assert from 'node:assert/strict';
import { test } from 'vitest';
import { CODING_AGENTS } from '../../../integration/endpoint/matrix/coding-agent-pairs.ts';
import { clients, runAgentProof } from './agent-client-strict-proof.mjs';

assert.deepEqual(Object.keys(clients).sort(), Object.keys(CODING_AGENTS).sort());
for (const agent of Object.keys(clients)) {
  test(`${agent} writes and executes a program and reports its fresh UUID through the gateway`, context => runAgentProof(agent, context));
}
