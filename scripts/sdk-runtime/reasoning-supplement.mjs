import { singleWireOperation } from '../../typescript/packages/provider-configuration/dist/group-operations.js';
import assert from 'node:assert/strict';
import { getCompiledProviderConfiguration } from '../../typescript/packages/provider-runtime-assets/dist/compiled-runtime-authority.js';
import { sealArtifact } from '../../typescript/packages/provider-configuration/dist/index.js';
import { CanonicalResponseRequestSchema } from '../../typescript/packages/core/dist/ir/index.js';
import { singletonQualificationAuthority } from './authority.mjs';
import { reasoningInventory } from './reasoning-matrix.mjs';

const plain = 'tokedex.plain-reasoning.v1:dGhvdWdodA==';
const bom = 'tokedex.plain-reasoning.v1:77u/dGhvdWdodA==';
const visible = [{ type: 'reasoning_text', text: 'thought' }];
const reason = extra => ({ type: 'reasoning', id: 'rs_fixture', assistantMessageId: 'assistant', content: visible, summary: [], ...extra });
const reference = itemId => [{ type: 'openai.reasoning', itemId }];

/** Additional protocol controls, separate from the frozen primary inventory. */
export function reasoningSupplement() {
  const primary = reasoningInventory();
  const installed = getCompiledProviderConfiguration();
  // Provider-state continuation on xAI's Responses wire is a reviewed
  // per-model binding, not a host-wide one, so the Group this target replays
  // encrypted state through must bind it. Without that the pick follows
  // catalogue order onto an xAI model whose probe proved only streaming and
  // history, and the controls below ask it for a capability it does not have.
  const selected = installed.deploymentGroups.find(group => group.enabled && group.addressable !== false
    && group.clientDialectId === 'openai.responses' && singleWireOperation(group).providerDialectId === 'openai.responses'
    && singleWireOperation(group).continuationDomainId === 'xai.responses.conversation' && group.deploymentIds.length === 1
    && group.capabilities.includes('conversation.history') && group.capabilities.includes('continuation.provider-state'));
  assert.ok(selected, 'installed native xAI Responses continuation authority');
  const group = structuredClone(selected);
  group.publicModelId = 'fixture-xai-references';
  const { contentDigest: _digest, ...body } = structuredClone(installed);
  body.deploymentGroups = body.deploymentGroups.map(candidate => candidate.groupId === group.groupId ? group : candidate);
  const deployment = installed.deployments.find(value => value.deploymentId === group.deploymentIds[0]);
  const authority = singletonQualificationAuthority(sealArtifact('compiled-provider-configuration.v1', body), { alias: group.publicModelId, deploymentId: deployment.deploymentId });
  const xai = { dialect: 'xai.responses', model: group.publicModelId, group, deployment, authority };
  const targets = [...primary.targets, xai];
  const identity = {
    'public-and-nested': reason({ id: 'rs_xai_fixture', providerState: reference('rs_xai_fixture') }),
    'nested-only': reason({ providerState: reference('rs_xai_fixture') }),
    'nested-without-public-id': reason({ id: undefined, providerState: reference('rs_xai_fixture') }),
    'public-with-other-nested-id': reason({ id: 'rs_xai_fixture', providerState: reference('rs_other') }),
    'public-no-state': reason({ id: 'rs_xai_fixture' }),
    'public-empty-history': reason({ id: 'rs_xai_fixture', content: [] }),
    'nested-empty-history': reason({ content: [], providerState: reference('rs_xai_fixture') }),
    'public-summary': reason({ id: 'rs_xai_fixture', content: [], summary: [{ type: 'summary_text', text: 'summary' }] }),
    'nested-summary': reason({ content: [], summary: [{ type: 'summary_text', text: 'summary' }], providerState: reference('rs_xai_fixture') }),
    'bare-reference': { type: 'item_reference', id: 'rs_xai_fixture' },
    'ordinary-openai-control': reason({ providerState: reference('rs_fixture') }),
    'own-xai-encrypted-control': reason({ id: 'rs_xai_fixture', providerState: [{ type: 'xai.reasoning', encryptedContent: 'opaque-fixture' }] }),
    'null-top-reference': reason({ id: 'rs_xai_fixture', encryptedContent: null, providerState: reference('rs_xai_fixture') }),
    'empty-top-reference': reason({ id: 'rs_xai_fixture', encryptedContent: '', providerState: reference('rs_xai_fixture') }),
    'empty-nested-not-reference': reason({ id: 'rs_xai_fixture', providerState: [{ type: 'openai.reasoning', itemId: 'rs_xai_fixture', encryptedContent: '' }] }),
    'opaque-nested-not-reference': reason({ id: 'rs_xai_fixture', providerState: [{ type: 'openai.reasoning', itemId: 'rs_xai_fixture', encryptedContent: 'opaque-fixture' }] }),
  };
  const profiles = [];
  const cells = [];
  function add(block, name, items, selectedTargets, includes) {
    profiles.push({ block, name, items: JSON.parse(JSON.stringify(items)) });
    for (const target of selectedTargets) for (const policy of ['strict', 'best_effort']) for (const include of includes) {
      const input = JSON.parse(JSON.stringify({ model: target.model, input: [{ type: 'message', role: 'user', content: 'Continue.' }, ...items], ...(include === 'none' ? {} : { include: include === 'singleton' ? ['reasoning.encrypted_content'] : ['reasoning.encrypted_content', 'unknown'] }) }));
      CanonicalResponseRequestSchema.parse(input);
      cells.push({ id: `${block}/${name}/${target.dialect}/${policy}/${include}`, block, profile: name, target: target.dialect, policy, include, operation: 'responses.create', input });
    }
  }
  for (const [name, item] of Object.entries(identity)) add('xai-identity', name, [item], [xai, ...primary.targets.slice(0, 2)], ['none', 'singleton']);
  const chat = primary.targets.find(target => target.dialect === 'openai.chat-completions');
  for (const [encoding, encryptedContent] of Object.entries({ bom, plain })) for (const nested of [false, true]) for (const text of [false, true]) {
    add('bom-custody', `${encoding}/nested-${nested}/visible-${text}`, [reason({ encryptedContent, content: text ? visible : [], ...(nested ? { providerState: [{ type: 'openai.reasoning', itemId: 'rs_fixture', encryptedContent }] } : {}) })], [chat], ['none', 'singleton', 'mixed']);
  }
  const mismatch = index => reason({ id: `rs_fixture_${index}`, assistantMessageId: `assistant-${index}`, encryptedContent: plain, providerState: [{ type: 'openai.reasoning', itemId: `rs_fixture_${index}`, encryptedContent: plain }], content: [{ type: 'reasoning_text', text: 'different thought' }] });
  const summary = reason({ id: 'rs_summary', assistantMessageId: 'assistant-summary', content: [], summary: [{ type: 'summary_text', text: 'summary' }] });
  for (const [name, items] of Object.entries({ pair: [mismatch(1), mismatch(2)], 'mismatch-then-summary': [mismatch(1), summary], 'summary-then-mismatch': [summary, mismatch(2)], 'single-control': [mismatch(1)] })) add('mismatch-order', name, items, [chat], ['singleton']);
  return { profiles, targets, cells, exclusions: [
    ...primary.exclusions,
    'The supplemental identity block selects native xAI and the materially different OpenAI Responses/Chat targets, both policies, absent/singleton include. Unknown include admission and the Messages target remain in the unchanged primary inventory; they are not identity-preparation controls here.',
    'BOM custody is the Chat plain-envelope replay seam, with top-only/matching-state and absent/singleton/mixed includes. Native Responses transports envelopes instead of decoding them; it is not a BOM replay target.',
    'Mismatch-order controls use singleton include so envelope decoding is actually admitted. Missing/mixed include would test a different refusal, already retained in the primary inventory.',
  ], counts: { xaiIdentity: 192, bomCustody: 48, mismatchOrder: 8, total: cells.length } };
}
