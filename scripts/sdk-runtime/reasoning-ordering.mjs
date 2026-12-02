import assert from 'node:assert/strict';
import { CanonicalResponseRequestSchema } from '../../typescript/packages/core/dist/ir/index.js';
import { reasoningInventory } from './reasoning-matrix.mjs';
import { reasoningSupplement } from './reasoning-supplement.mjs';

export function permutations(items) {
  if (items.length === 0) return [[]];
  return items.flatMap((item, index) => permutations(items.filter((_, at) => at !== index)).map(rest => [item, ...rest]));
}

/** Every across-item permutation, with separate field and analysis-phase controls. */
export function reasoningOrdering() {
  const primary = reasoningInventory();
  const targets = reasoningSupplement().targets;
  const cells = [];
  const profiles = [];
  const user = { type: 'message', role: 'user', content: 'Continue.' };
  const includes = ['none', 'singleton', 'mixed'];
  function add(block, profile, items, selectedTargets, fields = {}) {
    profiles.push({ block, profile, items, fields });
    for (const target of selectedTargets) for (const policy of ['strict', 'best_effort']) for (const include of includes) {
      const input = structuredClone({ model: target.model, input: [user, ...items], ...fields,
        ...(include === 'none' ? {} : { include: include === 'singleton' ? ['reasoning.encrypted_content'] : ['reasoning.encrypted_content', 'unknown'] }) });
      CanonicalResponseRequestSchema.parse(input);
      cells.push({ id: `${block}/${profile}/${target.dialect}/${policy}/${include}`, block, profile, target: target.dialect, policy, include, operation: 'responses.create', input });
    }
  }
  for (const source of primary.profiles.filter(profile => profile.kind === 'powerset')) {
    for (const [index, items] of permutations(source.items).entries()) add('permutation', `${source.id}/order-${index}`, items, primary.targets);
  }
  const signed = primary.profiles.find(profile => profile.id === 'product/absent/signed/visible-false/summary-false/matching').items[0];
  const own = { type: 'reasoning', id: 'rs_xai_fixture', assistantMessageId: 'assistant-own', content: [], summary: [], encryptedContent: 'opaque-fixture', providerState: [{ type: 'xai.reasoning', encryptedContent: 'opaque-fixture' }] };
  for (const [index, items] of permutations([signed, own]).entries()) add('metadata-order', `foreign-own/order-${index}`, items, targets);
  const mismatch = primary.profiles.find(profile => profile.id === 'custody/plain-visible-mismatch').items[0];
  const summary = { type: 'reasoning', id: 'rs_summary', assistantMessageId: 'assistant-summary', content: [], summary: [{ type: 'summary_text', text: 'summary' }] };
  const partState = primary.profiles.find(profile => profile.id === 'custody/visible-part-state').items[0];
  const visible = primary.profiles.find(profile => profile.id === 'product/absent/reference/visible-true/summary-false/matching').items[0];
  const plain = primary.profiles.find(profile => profile.id === 'custody/plain-visible-matching').items[0];
  const controls = {
    none: {}, obfuscation: { streamOptions: { includeObfuscation: true } },
    'usage-false': { streamOptions: { includeUsage: false } },
    'obfuscation-usage-false': { streamOptions: { includeObfuscation: true, includeUsage: false } },
    'obfuscation-false': { streamOptions: { includeObfuscation: false } },
    'usage-true': { streamOptions: { includeUsage: true } },
    'both-true': { streamOptions: { includeObfuscation: true, includeUsage: true } },
    background: { background: true },
    'all-controls': { background: true, streamOptions: { includeObfuscation: true, includeUsage: true } },
  };
  for (const [name, source] of Object.entries({ mismatch: [mismatch], summary: [summary], 'part-state': [partState], visible: [visible], plain: [plain], 'mismatch-summary': [mismatch, summary] })) {
    for (const [order, items] of permutations(source).entries()) for (const location of ['input', 'string-instructions', 'message-instructions', 'history-instructions']) for (const [control, options] of Object.entries(controls)) {
      const fields = { ...options,
        ...(location === 'string-instructions' ? { instructions: 'Be concise.' }
          : location === 'message-instructions' ? { instructions: [{ type: 'message', role: 'developer', content: 'Be concise.' }] }
            : location === 'history-instructions' ? { instructions: items } : {}) };
      add('field-control', `${name}/order-${order}/${location}/${control}`, location === 'history-instructions' ? [] : items, primary.targets, fields);
    }
  }
  const counts = { orderedPowersetProfiles: profiles.filter(p => p.block === 'permutation').length,
    permutations: cells.filter(c => c.block === 'permutation').length,
    metadataOrder: cells.filter(c => c.block === 'metadata-order').length,
    fieldControl: cells.filter(c => c.block === 'field-control').length, total: cells.length };
  return { targets, profiles, cells, counts, exclusions: [...primary.exclusions,
    'Every permutation of every original across-item powerset is executed, including the empty set; the preceding user stays fixed. Items retain their original identity and assistantMessageId while reordered.',
    'The new foreign/own incoherent-metadata pair has both permutations on all four selected targets. Every field-control pair has both permutations on all three original target families, both policies and all includes.',
    'Field controls cover input, string instructions, message-array instructions and reasoning-array instructions. Independent control variants cover absent/false/true stream flags, combined flags, background and all controls. Invalid canonical values and real streaming transport are outside this nonstreaming diagnostic inventory.',
  ] };
}
