import assert from 'node:assert/strict';
import { CanonicalResponseRequestSchema } from '../../typescript/packages/core/dist/ir/index.js';
import { reasoningSignedControls } from './reasoning-signed-controls.mjs';
import { permutations } from './reasoning-ordering.mjs';

/** Preserve the first inventory and add native grouping, signed shape and result-name boundaries. */
export function reasoningNativeControls() {
  const original = reasoningSignedControls();
  const { targets } = original;
  const cells = [...original.cells];
  const profiles = [...original.profiles];
  const messages = targets.find(target => target.dialect === 'anthropic.messages');
  const google = targets.find(target => target.dialect === 'google.generate-content');
  const signed = { type: 'reasoning', id: 'rs_signed', assistantMessageId: 'assistant-signed', content: [{ type: 'reasoning_text', text: 'own' }], summary: [], providerState: [{ type: 'anthropic.thinking', signature: 'SIG-ANTHROPIC' }] };
  const redacted = { type: 'reasoning', id: 'rs_redacted', assistantMessageId: 'assistant-redacted', content: [], summary: [], providerState: [{ type: 'anthropic.redacted_thinking', data: 'REDACTED-DATA' }] };
  function add(block, name, items, target, extra = {}) {
    profiles.push({ block, name, items, extra });
    for (const policy of ['strict', 'best_effort']) {
      const input = { model: target.model, input: [{ type: 'message', role: 'user', content: 'Continue.' }, ...items], ...extra };
      CanonicalResponseRequestSchema.parse(input);
      cells.push({ id: `${block}/${name}/${target.dialect}/${policy}`, block, profile: name, target: target.dialect, policy, operation: 'responses.create', input });
    }
  }
  for (const same of [false, true]) for (const text of [false, true]) {
    const second = text ? { type: 'message', role: 'assistant', assistantMessageId: 'assistant-text', content: 'ordinary text' } : structuredClone(redacted);
    if (same) second.assistantMessageId = signed.assistantMessageId;
    for (const [order, items] of permutations([signed, second]).entries()) add('native-groups', `same-${same}/text-${text}/order-${order}`, items, messages);
  }
  for (const count of [0, 1, 2]) for (const summary of [false, true]) {
    add('native-shape', `parts-${count}/summary-${summary}`, [{ ...signed, content: Array.from({ length: count }, (_, index) => ({ type: 'reasoning_text', text: index === 0 ? 'own' : ' second' })), summary: summary ? [{ type: 'summary_text', text: 'summary' }] : [] }], messages);
  }
  for (const content of [[], [{ type: 'reasoning_text', text: 'ordinary text' }]]) add('native-shape', `redacted/content-${content.length}`, [{ ...redacted, content }], messages);
  const tools = [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }];
  for (const signed of [false, true]) for (const named of [false, true]) for (const instructions of [false, true]) for (const include of [false, true]) {
    const call = { type: 'function_call', callId: 'call-boundary', callIdSource: 'provider', name: 'lookup', arguments: '{}', assistantMessageId: 'assistant-call', ...(signed ? { providerState: [{ type: 'google.thought_signature', signature: 'U0lHLUdPT0dMRQ==', encoding: 'base64' }] } : {}) };
    const output = { type: 'function_call_output', callId: 'call-boundary', output: 'ok', ...(named ? { name: 'explicit-result-name' } : {}) };
    for (const [order, items] of permutations([call, output]).entries()) add('google-result', `signed-${signed}/named-${named}/instructions-${instructions}/include-${include}/order-${order}`, items, google, { tools, ...(instructions ? { instructions: 'Be concise.' } : {}), ...(include ? { include: ['reasoning.encrypted_content'] } : {}) });
  }
  return { targets, profiles, cells, counts: { inherited: original.cells.length, nativeGroups: 16, nativeShape: 16, googleResult: 64, total: cells.length }, exclusions: [
    ...original.exclusions.filter(value => !value.startsWith('Deferred own signed Anthropic two-piece')),
    'The historical signed-controls inventory and RED remain unchanged. Its own two-piece exclusion is superseded here: native-shape parts-2 explicitly executes that now-included case under both policies.',
    'Native grouping enumerates same/distinct assistant IDs and signed+redacted/signed+ordinary text, both item orders. Google result naming enumerates signed/unsigned calls, absent/explicit result names, both orders, instructions absent/string and include absent/singleton.',
    'Diagnostic-only same-dispatch differences may be deferred only with attributable untouched base/head public evidence and an explicit per-cell/language receipt; raw full comparisons remain unchanged.',
  ] };
}
