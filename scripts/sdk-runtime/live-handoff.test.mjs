// Replays the live suite's handoffs whose Messages hosts share signed thinking
// under a Tokedex label, on every SDK and the gateway. Each turn is pinned to
// the next host of one model, so each host must accept thinking that a provider
// outside the turn's own pin issued. live-cell.test.mjs covers Claude's
// handoffs, whose signatures travel without a label.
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

const replay = (cell, surface, recorded) => {
  const [job] = liveJobs([cell], { surfaces: [surface] });
  return runLiveCell(job, { authority: pinnedQualificationAuthority(authority, cell), credentials, environment: process.env,
    timeoutMs: 60_000, maxOutputTokens: 2048, retryDelayMs: 0, consume, consumeGateway, recorded });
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
    for (const cell of limited) {
      const unsigned = await replay(cell, surface, () => agentFixtures(cell));
      assert.equal(unsigned.disposition, 'passed', `${cell.key}: ${describeOutcome(unsigned)}`);
      assert.ok(unsigned.attempts[0].unsignedHandoffs.every((handoff) => handoff.unsignedThinking));
      const signed = await replay(cell, surface, () => agentFixtures(cell).map(({ json }, turn) => ({ json: { ...json,
        content: json.content.map((block) => block.type === 'thinking' ? { ...block, signature: `fixture-signature-${turn}` } : block) } })));
      assert.equal(signed.disposition, 'sdk-failure', `${cell.key}: ${describeOutcome(signed)}`);
      const refusing = cell.hops.findIndex((hop) => !admitsSignedThinking(hop));
      const last = signed.attempts.at(-1);
      assert.equal(last.deploymentId, cell.hops[refusing].deploymentId);
      assert.equal(last.requests.length, refusing, 'the refused turn reaches no provider');
    }
  });
}
