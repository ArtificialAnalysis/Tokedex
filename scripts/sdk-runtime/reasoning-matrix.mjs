import { singleWireOperation } from '../../typescript/packages/provider-configuration/dist/group-operations.js';
import assert from 'node:assert/strict';
import { getCompiledProviderConfiguration } from '../../typescript/packages/provider-runtime-assets/dist/compiled-runtime-authority.js';
import { sealArtifact } from '../../typescript/packages/provider-configuration/dist/index.js';
import { CanonicalResponseRequestSchema, createInvocationSecretRegistry } from '../../typescript/packages/core/dist/ir/index.js';
import { decodeCanonicalResponsesRequest } from '../../typescript/packages/codecs/dist/responses/index.js';
import { singletonQualificationAuthority } from './authority.mjs';

const plain = 'tokedex.plain-reasoning.v1:dGhvdWdodA==';
const user = { type: 'message', role: 'user', content: 'Continue.' };
const reasoning = (extra = {}) => ({ type: 'reasoning', id: 'rs_fixture', assistantMessageId: 'assistant', content: [], summary: [], ...extra });
const visible = [{ type: 'reasoning_text', text: 'thought' }];
const state = (type, encryptedContent) => type === 'openai.reasoning'
  ? [{ type, itemId: 'rs_fixture', ...(encryptedContent === undefined ? {} : { encryptedContent }) }]
  : type === 'xai.reasoning' ? [{ type, encryptedContent }]
    : [{ type, signature: 'signature-fixture' }];

/** Complete compatible single-slot products plus every across-item carrier subset. */
export function reasoningProfiles() {
  const profiles = [];
  const tops = { absent: {}, opaque: { encryptedContent: 'opaque-fixture' }, plain: { encryptedContent: plain } };
  const states = {
    absent: {}, reference: { providerState: state('openai.reasoning') },
    openaiOpaque: { providerState: state('openai.reasoning', 'opaque-fixture') },
    openaiPlain: { providerState: state('openai.reasoning', plain) },
    xai: { providerState: state('xai.reasoning', 'opaque-fixture') },
    signed: { providerState: state('anthropic.thinking') },
  };
  for (const [top, topFields] of Object.entries(tops)) for (const [carrier, stateFields] of Object.entries(states)) {
    for (const text of [false, true]) for (const summary of [false, true]) for (const identity of ['matching', 'different', 'absent']) {
      const item = reasoning({ ...topFields, ...stateFields, content: text ? visible : [], summary: summary ? [{ type: 'summary_text', text: 'summary' }] : [] });
      if (identity === 'different') item.id = 'rs_other';
      if (identity === 'absent') delete item.id;
      profiles.push({ id: `product/${top}/${carrier}/visible-${text}/summary-${summary}/${identity}`, kind: 'product', items: [item] });
    }
  }
  const carriers = [
    reasoning(tops.opaque), reasoning(states.openaiOpaque), reasoning(states.xai), reasoning(states.signed),
    reasoning({ ...states.reference, content: visible }), reasoning({ ...tops.plain, ...states.openaiPlain }),
  ];
  for (let mask = 0; mask < 64; mask++) {
    const items = carriers.flatMap((item, index) => mask & (1 << index) ? [structuredClone(item)] : []);
    for (const [index, item] of items.entries()) item.assistantMessageId = `assistant-${index}`;
    profiles.push({ id: `powerset/${mask.toString(2).padStart(6, '0')}`, kind: 'powerset', items });
  }
  const sensitiveValues = createInvocationSecretRegistry();
  let decoded;
  try {
    decoded = decodeCanonicalResponsesRequest({ model: 'fixture-route', input: [{ role: 'user', content: 'Continue.' }, { type: 'reasoning', id: 'rs_fixture', encrypted_content: 'opaque-fixture', summary: [] }] }, {
      request: { dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict' }, sensitiveValues,
    }).value.request.input[1];
  } finally { sensitiveValues.dispose(); }
  decoded.assistantMessageId = 'assistant';
  const custody = {
    'actual-responses-decoder-dual': decoded,
    'plain-visible-mismatch': reasoning({ ...tops.plain, ...states.openaiPlain, content: [{ type: 'reasoning_text', text: 'different thought' }] }),
    'plain-wrong-item-id': reasoning({ ...tops.plain, providerState: [{ type: 'openai.reasoning', itemId: 'rs_other', encryptedContent: plain }] }),
    'plain-nested-opaque': reasoning({ ...tops.plain, ...states.openaiOpaque }),
    'opaque-nested-plain': reasoning({ ...tops.opaque, ...states.openaiPlain }),
    'null-top-reference-visible': reasoning({ encryptedContent: null, ...states.reference, content: visible }),
    'null-top-opaque-state': reasoning({ encryptedContent: null, ...states.openaiOpaque }),
    'empty-top-reference-visible': reasoning({ encryptedContent: '', ...states.reference, content: visible }),
    'empty-top-empty-state': reasoning({ encryptedContent: '', providerState: state('openai.reasoning', '') }),
    'visible-part-state': reasoning({ content: [{ type: 'reasoning_text', text: 'thought', providerState: [{ type: 'google.thought_signature', signature: 'c2ln', encoding: 'base64' }] }] }),
    'empty-visible-part': reasoning({ ...states.reference, content: [{ type: 'reasoning_text', text: '' }] }),
    'visible-split-parts': reasoning({ ...states.reference, content: [{ type: 'reasoning_text', text: 'tho' }, { type: 'reasoning_text', text: 'ught' }] }),
    'plain-empty-text': reasoning({ encryptedContent: 'tokedex.plain-reasoning.v1:', providerState: state('openai.reasoning', 'tokedex.plain-reasoning.v1:') }),
    'plain-noncanonical-bits': reasoning({ encryptedContent: 'tokedex.plain-reasoning.v1:dGhvdWdodB==', providerState: state('openai.reasoning', 'tokedex.plain-reasoning.v1:dGhvdWdodB==') }),
    'plain-invalid-base64': reasoning({ encryptedContent: 'tokedex.plain-reasoning.v1:!!!!' }),
    'plain-invalid-utf8': reasoning({ encryptedContent: 'tokedex.plain-reasoning.v1:/w==' }),
    'plain-unpadded-base64': reasoning({ encryptedContent: 'tokedex.plain-reasoning.v1:dGhvdWdodA' }),
    'plain-wrong-version': reasoning({ encryptedContent: 'tokedex.plain-reasoning.v2:dGhvdWdodA==' }),
    'visible-no-id-reference': reasoning({ id: undefined, ...states.reference, content: visible }),
    'plain-visible-matching': reasoning({ ...tops.plain, ...states.openaiPlain, content: visible }),
  };
  for (const [id, item] of Object.entries(custody)) profiles.push({ id: `custody/${id}`, kind: 'custody', items: [JSON.parse(JSON.stringify(item))] });
  return profiles;
}

export const reasoningExclusions = [
  'A scalar encryptedContent slot cannot simultaneously contain opaque and plain values; both assignments are enumerated, and their separate-item combination is in the powerset.',
  'Canonical reasoning providerState is an optional singleton tuple. Multiple typed states on one item are invalid; all carrier subsets are instead enumerated as separate items.',
  'Invalid typed-state assignments (OpenAI without itemId, xAI without nonempty ciphertext, Anthropic with OpenAI-only fields) are not canonical inputs.',
  'Messages CLIENT resource is absent from Router in every SDK: typescript/packages/sdk/src/router.ts:315-317, python/src/tokedex/sdk/router.py:90-91, rust/crates/tokedex/src/router.rs:48-52. No Messages decoder block or codec-only substitute.',
];

/** Route selection uses installed protocol, capability, and omission authority only. */
export function reasoningInventory() {
  const installed = getCompiledProviderConfiguration();
  const profiles = reasoningProfiles();
  const targets = ['openai.responses', 'openai.chat-completions', 'anthropic.messages'].map((dialect, index) => {
    // The cells run against this Group through each SDK, which sets no tenant
    // slots, so a member that needs one (a region, a resource or account name)
    // resolves no endpoint and every consumer refuses before reasoning is
    // reached -- each in its own words, which the oracle then reads as a
    // language difference. Take a member a consumer can actually address.
    const addressable = group => group.deploymentIds.every(id => Object.keys(
      installed.deployments.find(deployment => deployment.deploymentId === id)?.slotResolverRefs ?? {}).length === 0);
    const selected = installed.deploymentGroups.find(group => group.enabled && group.addressable !== false
      && group.clientDialectId === 'openai.responses' && singleWireOperation(group).providerDialectId === dialect
      && group.deploymentIds.length === 1 && group.capabilities.includes('conversation.history') && addressable(group)
      // The native Responses boundary needs a route that refuses foreign state
      // even at best effort. The sample selects a separate route for omission.
      && (dialect !== 'openai.responses' || (singleWireOperation(group).continuationDomainId === 'openai.responses.conversation'
        && !singleWireOperation(group).fidelityAdmission.requestModes.includes('best_effort')))
      // The Messages cases use Anthropic-owned signed and redacted thinking blocks.
      && (dialect !== 'anthropic.messages' || (singleWireOperation(group).continuationDomainId === 'anthropic.messages.conversation'
        && group.capabilities.includes('reasoning.redacted-state') && group.capabilities.includes('reasoning.signed-state')))
      // The Chat cells replay tool calls, so that route must also admit the function round trip.
      && (dialect !== 'openai.chat-completions' || (singleWireOperation(group).fidelityAdmission.degradationDecisions.some(rule => rule.degradationId === 'drop-foreign-reasoning-replay')
        && group.capabilities.includes('tools.function-roundtrip'))));
    assert.ok(selected, `installed ${dialect} target`);
    let authority = structuredClone(installed);
    const group = authority.deploymentGroups.find(group => group.groupId === selected.groupId);
    group.publicModelId = `fixture-reasoning-${index}`;
    const { contentDigest: _digest, ...body } = authority;
    authority = sealArtifact('compiled-provider-configuration.v1', body);
    const deployment = authority.deployments.find(deployment => deployment.deploymentId === group.deploymentIds[0]);
    authority = singletonQualificationAuthority(authority, { alias: group.publicModelId, deploymentId: deployment.deploymentId });
    return { dialect, model: group.publicModelId, group, deployment, authority };
  });
  const cells = [];
  for (const profile of profiles) for (const target of targets) for (const policy of ['strict', 'best_effort']) for (const include of ['none', 'singleton', 'mixed']) {
    const input = { model: target.model, input: [user, ...profile.items], ...(include === 'none' ? {} : { include: include === 'singleton' ? ['reasoning.encrypted_content'] : ['reasoning.encrypted_content', 'unknown'] }) };
    CanonicalResponseRequestSchema.parse(input);
    cells.push({ id: `core/${profile.id}/${target.dialect}/${policy}/${include}`, block: 'core', profile: profile.id, target: target.dialect, policy, include, operation: 'responses.create', input });
  }
  const decoder = {
    visible: reasoning({ providerState: state('openai.reasoning'), content: visible }),
    plain: reasoning({ encryptedContent: plain, providerState: state('openai.reasoning', plain), content: visible }),
    'plain-mismatch': custodyItem(profiles, 'plain-visible-mismatch'),
    'wrong-item-id': reasoning({ providerState: [{ type: 'openai.reasoning', itemId: 'rs_other' }], content: visible }),
  };
  for (const [profile, item] of Object.entries(decoder)) for (const target of targets) for (const policy of ['strict', 'best_effort']) {
    CanonicalResponseRequestSchema.parse({ model: target.model, input: [user, item] });
    const assistant = { role: 'assistant', content: '', replay: { schemaVersion: 1, assistantMessageId: item.assistantMessageId, items: [item] } };
    cells.push({ id: `decoder/${profile}/${target.dialect}/${policy}`, block: 'chat-decoder', profile, target: target.dialect, policy, operation: 'chat.create', input: { model: target.model, messages: [{ role: 'user', content: 'Continue.' }, assistant] } });
  }
  return { profiles, targets, cells, exclusions: reasoningExclusions, counts: { productProfiles: 216, powersetProfiles: 64, custodyProfiles: 20, core: cells.filter(cell => cell.block === 'core').length, chatDecoder: cells.filter(cell => cell.block === 'chat-decoder').length, total: cells.length } };
}

function custodyItem(profiles, id) { return profiles.find(profile => profile.id === `custody/${id}`).items[0]; }

/** Full fidelity and public diagnostics are compared without rewriting any fields. */
export function reasoningObservation(output) {
  return { ok: output.ok, ...(output.error === undefined ? {} : { error: output.error }), decisions: output.decisions,
    dispatches: output.requests.map(request => ({ method: request.method, url: request.url, body: request.body })) };
}

export function assertReasoningPayloadSafety(cell, output) {
  if (output.error?.kind === 'FidelityError') assert.equal(output.requests.length, 0, 'fidelity refusal must precede dispatch');
  if (cell.target !== 'openai.chat-completions') return;
  for (const request of output.requests) {
    const body = JSON.stringify(request.body);
    for (const forbidden of ['opaque-fixture', 'signature-fixture', 'tokedex.plain-reasoning']) {
      assert.ok(!body.includes(forbidden), `Chat dispatch exposed ${forbidden}`);
    }
  }
}
