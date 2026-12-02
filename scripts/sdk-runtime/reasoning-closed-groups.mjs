import assert from 'node:assert/strict';
import { CanonicalResponseRequestSchema } from '../../typescript/packages/core/dist/ir/index.js';
import { reasoningNativeControls } from './reasoning-native-controls.mjs';
import { permutations } from './reasoning-ordering.mjs';

/** Cross-field history uses one assistant-group lifetime, including instruction items. */
export function reasoningClosedGroups() {
  const original = reasoningNativeControls();
  const target = original.targets.find(target => target.dialect === 'anthropic.messages');
  const a = { type: 'reasoning', id: 'rs_instruction_a', assistantMessageId: 'assistant-a', content: [{ type: 'reasoning_text', text: 'own A' }], summary: [], providerState: [{ type: 'anthropic.thinking', signature: 'SIG-A' }] };
  const b = { type: 'reasoning', id: 'rs_redacted_b', assistantMessageId: 'assistant-b', content: [], summary: [], providerState: [{ type: 'anthropic.redacted_thinking', data: 'REDACTED-B' }] };
  const tail = { type: 'reasoning', id: 'rs_input_a', assistantMessageId: 'assistant-a', content: [{ type: 'reasoning_text', text: 'own A tail' }], summary: [], providerState: [{ type: 'anthropic.thinking', signature: 'SIG-A-TAIL' }] };
  const c = { type: 'message', role: 'assistant', assistantMessageId: 'assistant-c', content: 'ordinary C' };
  const cells = [...original.cells];
  const profiles = [...original.profiles];
  const seeds = { reopen: [a, b, tail], distinct: [a, b, c], adjacent: [a, tail], pair: [a, b] };
  for (const [seed, items] of Object.entries(seeds)) {
    for (const [order, ordered] of permutations(items).entries()) {
      for (let split = 1; split < ordered.length; split++) for (const user of [false, true]) {
        const name = `${seed}/order-${order}/split-${split}/user-${user}`;
        const input = { model: target.model, instructions: ordered.slice(0, split), input: [...(user ? [{ type: 'message', role: 'user', content: 'Continue.' }] : []), ...ordered.slice(split)] };
        CanonicalResponseRequestSchema.parse(input);
        profiles.push({ block: 'closed-groups', name, seed, items: ordered, split, user });
        for (const policy of ['strict', 'best_effort']) cells.push({ id: `closed-groups/${name}/${target.dialect}/${policy}`, block: 'closed-groups', profile: name, target: target.dialect, policy, operation: 'responses.create', input });
      }
    }
  }
  return { targets: original.targets, profiles, cells, counts: { inherited: original.cells.length, reopen: 48, distinct: 48, adjacent: 8, pair: 8, additive: 112, total: cells.length }, exclusions: [
    ...original.exclusions,
    'All permutations of the reopening and distinct three-item profiles and both two-item profiles cross each internal instructions/input split, with and without a boundary user, under both policies. Every input is canonical-valid.',
    'The exact instruction A / input user,B,A-tail finding is reopen/order-0/split-1/user-true. Adjacent same-ID replay without a boundary user remains an accepted coalescing control; instructions alone are not refused.',
    'Historical 294-cell proof remains immutable and does not claim to cover these additive cross-field lifetime controls.',
  ] };
}
