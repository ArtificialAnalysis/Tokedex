import { singleWireOperation } from '../../typescript/packages/provider-configuration/dist/group-operations.js';
import assert from 'node:assert/strict';
import { getCompiledProviderConfiguration } from '../../typescript/packages/provider-runtime-assets/dist/compiled-runtime-authority.js';
import { sealArtifact } from '../../typescript/packages/provider-configuration/dist/index.js';
import { CanonicalResponseRequestSchema } from '../../typescript/packages/core/dist/ir/index.js';
import { singletonQualificationAuthority } from './authority.mjs';
import { reasoningSupplement } from './reasoning-supplement.mjs';
import { permutations } from './reasoning-ordering.mjs';

/** Signed-state custody and its native positive controls, additive to earlier inventories. */
export function reasoningSignedControls() {
  const primary = reasoningSupplement();
  const installed = getCompiledProviderConfiguration();
  const drop = group => singleWireOperation(group).fidelityAdmission.degradationDecisions.some(rule => rule.degradationId === 'drop-foreign-reasoning-replay');
  function target(dialect, predicate) {
    const selected = installed.deploymentGroups.find(group => group.enabled && group.addressable !== false && group.clientDialectId === 'openai.responses' && group.deploymentIds.length === 1 && predicate(group));
    assert.ok(selected, dialect);
    const { contentDigest: _digest, ...body } = structuredClone(installed);
    const group = body.deploymentGroups.find(group => group.groupId === selected.groupId);
    group.publicModelId = `fixture-${dialect}`;
    const deployment = body.deployments.find(value => value.deploymentId === group.deploymentIds[0]);
    const authority = singletonQualificationAuthority(sealArtifact('compiled-provider-configuration.v1', body), { alias: group.publicModelId, deploymentId: deployment.deploymentId });
    return { dialect, model: group.publicModelId, group, deployment, authority };
  }
  const targets = [...primary.targets,
    // Every Chat adapter declares the drop as permission only: strict refuses, best effort drops.
    target('openai-chat', group => singleWireOperation(group).providerDialectId === 'openai.chat-completions' && group.capabilities.includes('tools.function-roundtrip') && drop(group)),
    target('google.generate-content', group => singleWireOperation(group).providerDialectId === 'google.generate-content' && drop(group)),
  ];
  const messages = targets.find(target => target.dialect === 'anthropic.messages');
  const google = targets.find(target => target.dialect === 'google.generate-content');
  const signature = [{ type: 'google.thought_signature', signature: 'U0lHLUdPT0dMRQ==', encoding: 'base64' }];
  const visible = text => [{ type: 'reasoning_text', text }];
  const reasoning = (name, fields) => ({ type: 'reasoning', id: `rs_${name}`, assistantMessageId: `assistant-${name}`, content: [], summary: [], ...fields });
  const minimax = reasoning('minimax', { providerState: [{ type: 'minimax.thinking', signature: 'SIG-MINIMAX' }], content: visible('mm') });
  const openai = reasoning('openai', { providerState: [{ type: 'openai.reasoning', itemId: 'rs_openai' }], content: visible('o') });
  const summary = reasoning('summary', { summary: [{ type: 'summary_text', text: 's' }] });
  const redacted = reasoning('redacted', { providerState: [{ type: 'anthropic.redacted_thinking', data: 'REDACTED-DATA' }] });
  const own = reasoning('anthropic', { providerState: [{ type: 'anthropic.thinking', signature: 'SIG-ANTHROPIC' }], content: visible('own') });
  const tools = [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }];
  const roundtrip = signed => [{ type: 'function_call', callId: 'call-fixture', callIdSource: 'provider', name: 'lookup', arguments: '{}', assistantMessageId: 'assistant-call', ...(signed ? { providerState: signature } : {}) }, { type: 'function_call_output', callId: 'call-fixture', output: 'ok' }];
  const profiles = [];
  const cells = [];
  function add(block, name, items, selectedTargets, { instructions, include, extra = {}, forbidden = [] } = {}) {
    profiles.push({ block, name, items, ...(instructions ? { instructions } : {}), ...(include ? { include } : {}), extra, forbidden });
    for (const target of selectedTargets) for (const policy of ['strict', 'best_effort']) {
      const input = { model: target.model, input: [{ type: 'message', role: 'user', content: 'Continue.' }, ...items], ...(instructions ? { instructions } : {}), ...(include ? { include } : {}), ...extra };
      CanonicalResponseRequestSchema.parse(input);
      const foreignTokens = forbidden.filter(token => !(token === 'SIG-ANTHROPIC' && target === messages) && !(token === 'U0lHLUdPT0dMRQ==' && target === google));
      cells.push({ id: `${block}/${name}/${target.dialect}/${policy}`, block, profile: name, target: target.dialect, policy, operation: 'responses.create', input, forbidden: foreignTokens });
    }
  }
  const foreign = ['SIG-MINIMAX', 'U0lHLUdPT0dMRQ=='];
  add('messages', 'M1-unsigned', [reasoning('unsigned', { content: visible('unsigned') })], [messages]);
  add('messages', 'M2-minimax-summary', [{ ...minimax, content: [], summary: summary.summary }], [messages], { forbidden: foreign });
  add('messages', 'M3-minimax-content-state', [{ ...minimax, content: [{ type: 'reasoning_text', text: 'p', providerState: signature }] }], [messages], { forbidden: foreign });
  for (const [name, items] of [['M6-minimax-openai', [minimax, openai]], ['M7-summary-minimax', [summary, minimax]]]) {
    for (const [order, permutation] of permutations(items).entries()) add('messages', `${name}/order-${order}`, permutation, [messages], { forbidden: foreign });
  }
  add('messages', 'M8-minimax-instructions', [], [messages], { instructions: [minimax], forbidden: foreign });
  add('messages', 'H9-minimax', [minimax], [messages], { forbidden: foreign });
  add('messages', 'H10-native-signed', [own], [messages]);
  add('messages', 'H3-native-redacted', [redacted], [messages]);
  add('redacted', 'H2-foreign-redacted', [redacted], targets.filter(target => target.dialect !== messages.dialect), { forbidden: ['REDACTED-DATA'] });
  for (const [order, items] of permutations([own, redacted]).entries()) add('messages', `native-signed-redacted/order-${order}`, items, [messages]);
  for (const [name, signed] of [['G1-G5-H11-H12-signed-call', true], ['G6-unsigned-control', false]]) {
    for (const [order, items] of permutations(roundtrip(signed)).entries()) add('tools', `${name}/order-${order}`, items, targets, { extra: { tools }, ...(signed ? { forbidden: foreign } : {}) });
  }
  // Tool calls are independent canonical items: preserve all orders of the signed
  // reasoning + call + output composition, rather than only provider wire order.
  for (const [order, items] of permutations([own, ...roundtrip(false)]).entries()) add('tools', `signed-reasoning-roundtrip/order-${order}`, items, targets, { extra: { tools }, forbidden: ['SIG-ANTHROPIC'] });
  for (const include of [undefined, ['reasoning.encrypted_content'], ['reasoning.encrypted_content', 'unknown']]) {
    const name = include === undefined ? 'absent' : include.length === 1 ? 'S7-singleton' : 'mixed';
    add('google-include', name, [], [google], { include });
    for (const [order, items] of permutations(roundtrip(true)).entries()) add('google-include', `${name}/native-call/order-${order}`, items, [google], { include, extra: { tools } });
  }
  const xai = targets.find(target => target.dialect === 'xai.responses');
  add('xai-custody', 'A5-top-opaque', [reasoning('top', { encryptedContent: 'TOP-OPAQUE' })], [xai], { forbidden: ['TOP-OPAQUE'] });
  add('xai-custody', 'H4-compaction', [{ type: 'compaction', assistantMessageId: 'assistant-compaction', encryptedContent: 'OPENAI-CIPHER' }], [xai], { forbidden: ['OPENAI-CIPHER'] });
  add('xai-custody', 'native-encrypted', [reasoning('xai_own', { providerState: [{ type: 'xai.reasoning', encryptedContent: 'XAI-CIPHER' }] })], [xai]);
  for (const [name, item] of [
    ['A12-bare', { type: 'item_reference', id: 'rs_xai_fixture' }],
    ['H6-nested', reasoning('reference', { content: visible('visible xai'), providerState: [{ type: 'openai.reasoning', itemId: 'rs_xai_fixture' }] })],
    ['A11-visible', reasoning('xai_visible', { content: visible('visible xai') })],
  ]) add('xai-projection', name, [item], targets.filter(target => ['xai.responses', 'openai.chat-completions', 'google.generate-content'].includes(target.dialect)));
  return { targets, profiles, cells, counts: Object.fromEntries([...new Set(cells.map(cell => cell.block))].map(block => [block, cells.filter(cell => cell.block === block).length]).concat([['total', cells.length]])), exclusions: [
    ...primary.exclusions,
    'Deferred own signed Anthropic two-piece shape (R-a/M9) is explicitly excluded; native single-piece, summary and redacted controls remain. This inventory does not claim that deferred cell matches.',
    'N2 projected indices, N3 domain classification, N4 hypothetical host custody, N5 admission duplication and N1 CI coverage are list-only follow-up candidates, not new implementation scope.',
    'All permutations of each new across-item profile are executed: MiniMax/OpenAI, summary/MiniMax, signed/redacted native, call/output and signed-reasoning/call/output. No invalid canonical tuple is executed or silently skipped.',
    'Google native call/include compositions also retain both call/output permutations. Include absent/singleton/mixed is exercised only for the authorized Google include seam.',
  ] };
}
