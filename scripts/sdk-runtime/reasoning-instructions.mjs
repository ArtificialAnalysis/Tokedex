import assert from 'node:assert/strict';
import { CanonicalResponseRequestSchema, ProviderReplayStateSchema } from '../../typescript/packages/core/dist/ir/index.js';
import { reasoningClosedGroups } from './reasoning-closed-groups.mjs';

/** Instruction history uses the codec's combined item indices, not only input. */
export function reasoningInstructions() {
  const original = reasoningClosedGroups();
  const targets = original.targets.filter(target => ['google.generate-content', 'openai.chat-completions', 'openai-chat'].includes(target.dialect));
  const google = targets.find(target => target.dialect === 'google.generate-content');
  const user = { type: 'message', role: 'user', content: 'Continue.' };
  const again = { type: 'message', role: 'user', content: 'Again.' };
  const visible = text => [{ type: 'reasoning_text', text }];
  const reasoning = (id, extra = {}) => ({ type: 'reasoning', assistantMessageId: id, content: [], summary: [], ...extra });
  const signature = [{ type: 'google.thought_signature', signature: 'U0lHLUdPT0dMRQ==', encoding: 'base64' }];
  const call = (id, callId, extra = {}) => ({ type: 'function_call', assistantMessageId: id, callId, callIdSource: 'provider', name: 'lookup', arguments: '{}', ...extra });
  const output = callId => ({ type: 'function_call_output', callId, output: 'ok' });
  const tools = [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }];
  const opaque = reasoning('a1', { id: 'rs_top_i', encryptedContent: 'TOP-OPAQUE' });
  const plain = reasoning('plain', { id: 'rs_plain', content: visible('unsigned visible thought') });
  const profiles = [...original.profiles];
  const cells = [...original.cells];
  function add(block, name, instructions, selectedTargets, { input = [again], extra = {}, forbidden = [] } = {}) {
    profiles.push({ block, name, instructions, input, extra, forbidden });
    for (const target of selectedTargets) for (const policy of ['strict', 'best_effort']) {
      const request = { model: target.model, instructions, input, ...extra };
      CanonicalResponseRequestSchema.parse(request);
      cells.push({ id: `${block}/${name}/${target.dialect}/${policy}`, block, profile: name, target: target.dialect, policy, operation: 'responses.create', input: request, forbidden });
    }
  }
  const foreign = ['SIG-ANTHROPIC', 'SIG-MINIMAX', 'XAI-CIPHER', 'OPENAI-CIPHER', 'TOP-OPAQUE'];
  for (const target of targets) {
    add('instructions', 'I1-signed-call', [user, call('a1', 'c1', { providerState: signature }), output('c1')], [target], { extra: { tools }, forbidden: [...foreign, ...(target === google ? [] : ['U0lHLUdPT0dMRQ=='])] });
    add('instructions', 'I2-anthropic-signed-plus-call', [user, reasoning('a1', { content: visible('t'), providerState: [{ type: 'anthropic.thinking', signature: 'SIG-ANTHROPIC' }] }), call('a1', 'c1'), output('c1')], [target], { extra: { tools }, forbidden: foreign });
    add('instructions', 'I3-minimax-with-input-call', [user, reasoning('a1', { content: visible('t'), providerState: [{ type: 'minimax.thinking', signature: 'SIG-MINIMAX' }] })], [target], { input: [again, call('a2', 'c2'), output('c2')], extra: { tools }, forbidden: foreign });
    add('instructions', 'I4-xai-state', [user, reasoning('a1', { id: 'rs_xai_i', content: visible('t'), providerState: [{ type: 'xai.reasoning', encryptedContent: 'XAI-CIPHER' }] })], [target], { forbidden: foreign });
    add('instructions', 'I5-top-opaque', [user, opaque], [target], { forbidden: foreign });
  }
  for (const [name, instructions] of [
    ['nonempty', [user, { ...opaque, content: visible('visible alongside ciphertext') }]],
    ['leading', [{ ...opaque, content: visible('visible alongside ciphertext') }]],
    ['offset', [{ type: 'message', role: 'system', content: 'Be concise.' }, user, opaque]],
    ['nested', [user, { ...opaque, providerState: [{ type: 'openai.reasoning', itemId: opaque.id, encryptedContent: opaque.encryptedContent }] }]],
    ['openai-state', [user, reasoning('a1', { id: 'rs_openai_i', providerState: [{ type: 'openai.reasoning', itemId: 'rs_openai_i' }] })]],
    ['opaque-plain', [user, opaque, plain]],
    ['plain-opaque', [user, plain, opaque]],
  ]) add('instructions-encrypted', name, instructions, [google], { forbidden: foreign });
  add('instructions-unsigned', 'visible', [user, plain], targets);
  const typed = reasoning('a1', { id: 'rs_xai_i', providerState: [{ type: 'xai.reasoning', encryptedContent: 'XAI-CIPHER' }] });
  for (const [name, instructions] of [
    ['empty', [user, typed]],
    ['nonempty', [user, { ...typed, content: visible('t') }]],
    ['leading', [typed]],
    ['offset', [{ type: 'message', role: 'system', content: 'Be concise.' }, user, typed]],
    ['top-empty', [user, { ...typed, encryptedContent: 'TOP-OPAQUE' }]],
    ['top-nonempty', [user, { ...typed, encryptedContent: 'TOP-OPAQUE', content: visible('t') }]],
    ['ordinary', [user, reasoning('ordinary', { content: visible('ordinary without replay state') })]],
  ]) add('instructions-xai', name, instructions, [google], { forbidden: foreign });
  const signedStates = [
    { type: 'minimax.thinking', signature: 'SIG-MINIMAX' },
    { type: 'anthropic.thinking', signature: 'SIG-ANTHROPIC' },
    { type: 'anthropic.redacted_thinking', data: 'REDACTED-ANTHROPIC' },
    { type: 'xai.reasoning', encryptedContent: 'XAI-CIPHER' },
    { type: 'openai.reasoning', itemId: 'rs_foreign', encryptedContent: 'OPENAI-CIPHER' },
    { type: 'bedrock.reasoning', signature: 'SIG-BEDROCK' },
    { type: 'bedrock.redacted_reasoning', data: 'UkVEQUNURUQtQkVEUk9DSw==' },
  ];
  const providerStateTypes = ProviderReplayStateSchema.options.map(option => option.shape.type.value).sort();
  assert.deepEqual([...signedStates.map(state => state.type), 'google.thought_signature', 'openai.audio'].sort(), providerStateTypes);
  const allForeign = [...foreign, 'REDACTED-ANTHROPIC', 'SIG-BEDROCK', 'UkVEQUNURUQtQkVEUk9DSw=='];
  for (const state of signedStates) for (const location of ['instructions', 'input']) for (const shape of ['empty', 'nonempty']) {
    const item = reasoning('foreign', { id: 'rs_foreign', content: shape === 'empty' ? [] : visible('foreign visible thought'), providerState: [state] });
    add('google-foreign', `${state.type}/${location}/${shape}`, location === 'instructions' ? [user, item] : [user], [google], { input: location === 'instructions' ? [again] : [again, item], forbidden: allForeign });
  }
  for (const location of ['instructions', 'input']) for (const shape of ['empty', 'nonempty']) for (const native of [false, true]) {
    const content = native ? [{ type: 'reasoning_text', text: shape === 'empty' ? '' : 'native visible thought', providerState: signature }] : shape === 'empty' ? [] : visible('unsigned visible thought');
    const item = reasoning('control', { content });
    add('google-reasoning-control', `${native ? 'native' : 'unsigned'}/${location}/${shape}`, location === 'instructions' ? [user, item] : [user], [google], { input: location === 'instructions' ? [again] : [again, item], forbidden: allForeign });
  }
  for (const location of ['instructions', 'input']) {
    const audio = { type: 'message', role: 'assistant', assistantMessageId: 'audio', content: [{ type: 'output_audio', providerState: [{ type: 'openai.audio', audioId: 'audio-synthetic' }] }] };
    add('google-audio-control', location, location === 'instructions' ? [user, audio] : [user], [google], { input: location === 'instructions' ? [again] : [again, audio], forbidden: allForeign });
    const nativeCall = [call('native-call', 'native-call', { providerState: signature }), output('native-call')];
    add('google-native-call', location, location === 'instructions' ? [user, ...nativeCall] : [user], [google], { input: location === 'instructions' ? [again] : [again, ...nativeCall], extra: { tools }, forbidden: allForeign });
  }
  // Precedence and order cells run in every SDK, so they use the states all
  // three carry; Bedrock's join when the Python and Rust IRs name them.
  const foreignItems = signedStates.filter(state => !state.type.startsWith('bedrock.')).map((state, index) => reasoning(`foreign-${index}`, { id: 'rs_foreign', providerState: [state] }));
  for (const item of foreignItems) add('google-precedence', item.providerState[0].type, [user, { ...item, encryptedContent: 'TOP-OPAQUE' }], [google], { forbidden: allForeign });
  for (const [name, instructions, input] of [
    ['forward', [user, ...foreignItems], [again]],
    ['reverse', [user, ...foreignItems.toReversed()], [again]],
    ['split-forward', [user, foreignItems[0]], [again, foreignItems[3]]],
    ['split-reverse', [user, foreignItems[3]], [again, foreignItems[0]]],
    ['leading', [foreignItems[0]], [again]],
    ['offset', [{ type: 'message', role: 'system', content: 'Be concise.' }, user, foreignItems[0]], [again]],
  ]) add('google-order', name, instructions, [google], { input, forbidden: allForeign });
  const summary = [{ type: 'summary_text', text: 'summary' }];
  const summaryItem = reasoning('control', { id: 'rs_summary', summary });
  for (const location of ['instructions', 'input']) for (const shape of ['empty', 'nonempty']) for (const native of [false, true]) {
    const content = native ? [{ type: 'reasoning_text', text: shape === 'empty' ? '' : 'native visible thought', providerState: signature }] : shape === 'empty' ? [] : visible('unsigned visible thought');
    const item = { ...summaryItem, content };
    add('google-summary', `${native ? 'native' : 'unsigned'}/${location}/${shape}`, location === 'instructions' ? [user, item] : [user], [google], { input: location === 'instructions' ? [again] : [again, item], forbidden: allForeign });
  }
  for (const state of signedStates) for (const location of ['instructions', 'input']) for (const shape of ['empty', 'nonempty']) {
    const item = reasoning('foreign', { id: 'rs_foreign', content: shape === 'empty' ? [] : visible('foreign visible thought'), summary, providerState: [state] });
    add('google-summary-state', `${state.type}/${location}/${shape}`, location === 'instructions' ? [user, item] : [user], [google], { input: location === 'instructions' ? [again] : [again, item], forbidden: allForeign });
  }
  for (const location of ['instructions', 'input']) for (const shape of ['empty', 'nonempty']) {
    const item = { ...summaryItem, content: shape === 'empty' ? [] : visible('visible with ciphertext'), encryptedContent: 'TOP-OPAQUE' };
    add('google-summary-top', `${location}/${shape}`, location === 'instructions' ? [user, item] : [user], [google], { input: location === 'instructions' ? [again] : [again, item], forbidden: allForeign });
  }
  for (const item of foreignItems) add('google-summary-precedence', item.providerState[0].type, [user, { ...item, summary, encryptedContent: 'TOP-OPAQUE' }], [google], { forbidden: allForeign });
  for (const [name, instructions, input] of [
    ['summary-first', [user, summaryItem, foreignItems[0]], [again]],
    ['state-first', [user, foreignItems[0], summaryItem], [again]],
    ['split-summary-first', [user, summaryItem], [again, foreignItems[0]]],
    ['split-state-first', [user, foreignItems[0]], [again, summaryItem]],
    ['leading', [summaryItem], [again]],
    ['offset', [{ type: 'message', role: 'system', content: 'Be concise.' }, user, summaryItem], [again]],
  ]) add('google-summary-order', name, instructions, [google], { input, forbidden: allForeign });
  for (const location of ['instructions', 'input']) {
    const item = { ...summaryItem, summary: [{ type: 'summary_text', text: '' }] };
    add('google-summary-empty-text', location, location === 'instructions' ? [user, item] : [user], [google], { input: location === 'instructions' ? [again] : [again, item], forbidden: allForeign });
  }
  return { targets: original.targets, profiles, cells, providerStateTypes, counts: { inherited: original.cells.length, instructions: 30, encrypted: 14, unsigned: 6, typed: 14, foreign: 56, controls: 24, precedence: 10, ordering: 12, summary: 106, additive: 272, total: cells.length }, exclusions: [
    ...original.exclusions,
    'The historical 406-input inventory is an unchanged prefix. Instruction profiles I1-I5 execute on Google and both Chat admission families under both policies; encrypted controls cover empty/nonempty text, combined indices 0/1/2, state presence, OpenAI references and both plain/opaque orders.',
    'Foreign Google signature dispatch to Chat and undisclosed Google substitution/Anthropic omission are held TS observations, never native acceptance expectations. Raw comparisons and payload safety assertions remain unchanged and may fail on the TS reference itself.',
    'Rust instruction-path refusal metadata and pre-refusal decisions remain visible diagnostic-only follow-up observations. No Rust runtime correction is included.',
    'The first 456 inputs are unchanged. Typed xAI instruction controls add empty/nonempty content, combined indices 0/1/2, precedence over top-level ciphertext and ordinary unsigned reasoning under both policies.',
    'The first 470 inputs are unchanged. Every schema-permitted foreign reasoning state is exercised in instructions/input with empty/nonempty content and both policies. Precedence and order cells use the states all three SDK IRs carry. Native Google and foreign OpenAI audio use their legal part/tool carriers; no invalid reasoning-item state is invented.',
    'The Bedrock reasoning states (foreign and summary-state cells) are port-pending: Python and Rust refuse them at canonical validation until the delivered canonical IR schema names them, so a full run lists those cells as expected diagnostic differences, not regressions. The bounded sample leaves them out.',
    'Anthropic and redacted instruction best-effort outcomes remain held observations, including existing empty native turns and refusals; no new refusal or undisclosed omission is authorized. Rust pre-refusal decisions remain listed differences.',
    'The summary block begins after the first 572 inputs, of which the first 470 are unchanged. Summary controls cover unsigned/native content, all legal foreign item states, top ciphertext, empty summary text, combined indices and item ordering. Anthropic instruction best-effort intersections remain held; summary-free native acceptance stays covered by the preserved prefix.',
  ] };
}
