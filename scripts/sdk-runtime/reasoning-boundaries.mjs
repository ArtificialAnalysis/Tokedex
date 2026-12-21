import { singleWireOperation } from '../../typescript/packages/provider-configuration/dist/group-operations.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { CanonicalResponseRequestSchema } from '../../typescript/packages/core/dist/ir/index.js';
import { reasoningInventory } from './reasoning-matrix.mjs';
import { permutations } from './reasoning-ordering.mjs';

/** Public factory custody and independent Responses input analysis. */
export async function reasoningBoundaries() {
  const primary = reasoningInventory();
  const facts = JSON.parse(await readFile(new URL('../../typescript/catalogue/sdk-runtime/provider-facts.v1.json', import.meta.url), 'utf8'));
  // A host replaying reasoning as a field; thinking-chunk replay rides in content instead.
  const host = facts.openAiCompatibleHosts.find(row => row.reasoningReplayField && row.reasoningReplayField !== 'thinking-chunk' && !['openai', 'anthropic', 'google', 'xai'].includes(row.providerId));
  assert.ok(host, 'installed reviewed Chat replay conventions');
  const native = primary.targets.find(target => target.dialect === 'openai.responses');
  assert.ok(!singleWireOperation(native.group).fidelityAdmission.degradationDecisions.some(rule => rule.degradationId === 'drop-foreign-reasoning-replay'));
  const common = { dialect: 'openai.chat-completions', model: 'fixture-native-model', capabilities: ['reasoning'], credential: 'fixture-credential', retries: { maxAttempts: 1 } };
  const targets = [
    { dialect: 'generic-chat', model: 'fixture-caller-model', coreProvider: { ...common, factory: 'openai-compatible', providerId: 'openai-compatible', origin: 'https://fixture.invalid' } },
    { dialect: 'reviewed-chat', model: 'fixture-caller-model', coreProvider: { ...common, providerId: host.providerId, origin: host.origin } },
    native,
  ];
  const plain = 'tokedex.plain-reasoning.v1:dGhvdWdodA==';
  const user = { type: 'message', role: 'user', content: 'Continue.' };
  const item = (id, mismatch, nested) => ({ type: 'reasoning', id, assistantMessageId: `assistant-${id}`, content: [{ type: 'reasoning_text', text: mismatch ? 'different thought' : 'thought' }], summary: [], encryptedContent: plain,
    ...(nested ? { providerState: [{ type: 'openai.reasoning', itemId: id, encryptedContent: plain }] } : {}) });
  const generic = [
    { profile: 'empty', items: [] },
    { profile: 'visible', items: [{ type: 'reasoning', id: 'rs_visible', assistantMessageId: 'assistant-visible', content: [{ type: 'reasoning_text', text: 'thought' }], summary: [] }] },
  ];
  for (const nested of [false, true]) {
    const matching = item(`rs_match_${nested}`, false, nested);
    const mismatch = item(`rs_mismatch_${nested}`, true, nested);
    generic.push({ profile: `matching/nested-${nested}`, items: [matching] }, { profile: `mismatch/nested-${nested}`, items: [mismatch] });
    for (const [order, items] of permutations([matching, mismatch]).entries()) generic.push({ profile: `pair/nested-${nested}/order-${order}`, items });
  }
  const cells = [];
  const profiles = [];
  function add(block, profile, items, target, location, include) {
    for (const policy of ['strict', 'best_effort']) {
      const input = { model: target.model, input: [user, ...(location === 'history-instructions' ? [] : items)],
        ...(location === 'history-instructions' ? { instructions: items }
          : location === 'string-instructions' ? { instructions: 'Be concise.' }
            : location === 'message-instructions' ? { instructions: [{ type: 'message', role: 'developer', content: 'Be concise.' }] } : {}),
        ...(include === 'none' ? {} : { include: include === 'singleton' ? ['reasoning.encrypted_content'] : ['reasoning.encrypted_content', 'unknown'] }) };
      CanonicalResponseRequestSchema.parse(input);
      cells.push({ id: `${block}/${profile}/${target.dialect}/${location}/${policy}/${include}`, block, profile, target: target.dialect, policy, include, location, operation: 'responses.create', input });
    }
  }
  for (const profile of generic) {
    profiles.push({ block: 'host-custody', ...profile });
    for (const target of targets.slice(0, 2)) for (const location of ['input', 'history-instructions']) add('host-custody', profile.profile, profile.items, target, location, 'singleton');
  }
  const reference = name => ({ type: 'reasoning', assistantMessageId: `assistant-${name}`, content: [{ type: 'reasoning_text', text: 'thought' }], summary: [], providerState: [{ type: 'openai.reasoning', itemId: `rs_xai_${name}` }] });
  const carriers = [reference('one'), reference('two'), { type: 'item_reference', id: 'rs_xai_three' }, { type: 'message', role: 'assistant', assistantMessageId: 'assistant-ordinary', content: 'Ordinary text.' }];
  for (let mask = 0; mask < 16; mask++) for (const [order, items] of permutations(carriers.filter((_, index) => mask & (1 << index))).entries()) {
    const profile = `powerset-${mask.toString(2).padStart(4, '0')}/order-${order}`;
    profiles.push({ block: 'responses-issues', profile, items });
    for (const location of ['input', 'string-instructions', 'message-instructions']) for (const include of ['none', 'singleton', 'mixed']) add('responses-issues', profile, items, native, location, include);
  }
  return { targets, profiles, cells, counts: { hostProfiles: generic.length, hostCustody: 80, orderedResponsesProfiles: 65, responsesIssues: 1170, total: cells.length }, exclusions: [
    ...primary.exclusions,
    'Generic-host custody uses the existing public coreProvider factory, explicitly declares reasoning, and never sets reviewed_host. Its reviewed-host control is selected from existing catalogue replay authority, with no new allowance.',
    'Each new across-item profile has every permutation. Generic same-custody matching/mismatch pairs retain both orders; Responses enumerates every ordered subset of two distinct nested-only references, a bare reference and ordinary assistant text.',
    'Generic custody uses singleton include to exercise envelope replay admission, at input and reasoning-array instructions. Native Responses uses absent/string/message-array instructions and absent/singleton/mixed include. Existing unchanged inventories retain Chat/Messages independent-control and first-replay-error coverage.',
  ] };
}
