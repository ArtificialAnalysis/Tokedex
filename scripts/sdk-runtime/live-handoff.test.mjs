// Replays the live suite's handoffs whose Messages hosts share signed thinking
// under a Tokedex label, on every SDK and the gateway. Each turn is pinned to
// the next host of one model, so each host is sent thinking that a provider
// outside the turn's own pin issued, or is served without it where its bindings
// don't admit it. live-cell.test.mjs covers Claude's handoffs, whose signatures
// travel without a label.
import assert from 'node:assert/strict';
import { afterAll, test } from 'vitest';
import { agenticCells, fixtureCredentials, pinnedQualificationAuthority, qualificationAuthority } from './authority.mjs';
import { consumeGateway } from './gateway-consumer.mjs';
import { admitsSignedThinking, agentFixtures } from './live-agent.mjs';
import { SURFACES, describeOutcome, liveJobs, runLiveCell } from './live-cell.mjs';
import { closeConsumers, consume } from './parity.mjs';

const { authority, cells } = await qualificationAuthority();
const credentials = fixtureCredentials(authority, 'fixture-key');
const UNLABELLED = ['anthropic.messages.conversation', 'minimax.messages.conversation'];
// A host that exchanges its key for a token first has no recorded token answer.
const labelled = agenticCells(authority, cells).filter((cell) => cell.scenario === 'handoff'
  && !UNLABELLED.includes(cell.continuationDomainId) && cell.hops.every((hop) => hop.tokenEndpoint === undefined));
const shared = labelled.filter((cell) => cell.hops.every(admitsSignedThinking));
const limited = labelled.filter((cell) => !cell.hops.every(admitsSignedThinking));

// `inspect` may corrupt what the caller and the harness see of a turn.
const replay = (cell, surface, recorded, inspect = () => {}) => {
  const observed = (call) => async (...args) => { const output = await call(...args); inspect(output); return output; };
  const [job] = liveJobs([cell], { surfaces: [surface] });
  return runLiveCell(job, { authority: pinnedQualificationAuthority(authority, cell), credentials, environment: process.env,
    timeoutMs: 60_000, maxOutputTokens: 2048, retryDelayMs: 0,
    consume: observed(consume), consumeGateway: observed(consumeGateway), recorded });
};

afterAll(closeConsumers);

for (const surface of SURFACES) {
  test(`${surface} carries labelled signed thinking through every pinned host of a model`, async () => {
    assert.ok(shared.length > 0, 'a labelled handoff whose hosts all admit signed thinking');
    for (const cell of shared) {
      const record = await replay(cell, surface, () => agentFixtures(cell));
      assert.equal(record.disposition, 'passed', `${cell.key}: ${describeOutcome(record)}`);
      assert.equal(record.attempts.length, 1);
      assert.equal(record.attempts[0].unsignedHandoffs, undefined, 'every earlier host handed on signed thinking');
    }
  });

  test(`${surface} sends a host that does not admit signed thinking only an unsigned handoff`, async () => {
    assert.ok(limited.length > 0, 'a labelled handoff with a host that does not admit signed thinking');
    for (const cell of limited) {
      // A pass means every earlier signature was left out and the caller was told.
      const signed = await replay(cell, surface, () => agentFixtures(cell));
      assert.equal(signed.disposition, 'passed', `${cell.key}: ${describeOutcome(signed)}`);
      assert.equal(signed.attempts[0].turns, cell.hops.length);
      const unsigned = await replay(cell, surface, () => agentFixtures(cell).map(({ json }) => ({ json: { ...json,
        content: json.content.map((block) => block.type === 'thinking' ? { ...block, signature: '' } : block) } })));
      assert.equal(unsigned.disposition, 'passed', `${cell.key}: ${describeOutcome(unsigned)}`);
      assert.ok(unsigned.attempts[0].unsignedHandoffs.every((handoff) => handoff.unsignedThinking));
      const unsignedHop = cell.hops.findIndex((hop) => !admitsSignedThinking(hop));
      const earlierTurns = ({ requests }) => requests.at(-1).body.messages.filter(({ role }) => role === 'assistant');
      for (const [corrupt, message] of [
        [(output) => { for (const report of [output.fidelityReport, ...output.decisions ?? []]) if (report) report.degradations = []; }, /must be told that the host was sent/u],
        [(output) => { earlierTurns(output)[0].content.unshift({ type: 'thinking', thinking: 'Kept.', signature: 'kept' }); }, /must leave out signed thinking/u],
      ]) {
        const failed = await replay(cell, surface, () => agentFixtures(cell), (output) => { if (earlierTurns(output).length === unsignedHop) corrupt(output); });
        assert.equal(failed.disposition, 'qualification-failure', `${cell.key}: ${describeOutcome(failed)}`);
        assert.match(failed.error.message, message);
      }
    }
  });
}
