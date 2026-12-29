// The parity fixture builders pick their representatives from the installed
// catalogue, so a wrong pick shows up only as a corpus that no longer exercises
// the case. These hold both predicates against a synthetic catalogue: the first
// against a deployment served on fewer dialects than a differential needs, the
// second against a Group member that binds no Responses reasoning.
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { GENERATION_DIALECTS, onOneWire, pickChatTemplate, pickOpenAiTemplate, pickSpanningResponsesGroup, servedOnEveryDialect, takesProviderStateContinuation, takesResponsesReasoning } from './selection.js';

const deployment = (deploymentId: string) => ({ deploymentId, enabled: true });
const group = (clientDialectId: string, deploymentIds: readonly string[]) => ({ clientDialectId, deploymentIds });

it('keeps the requested provider wire in a mixed Group, even when it has fewer members', () => {
  const slice = (providerDialectId: string, behaviorContractId: string) => ({ providerDialectId, effectiveBehaviorBindings: [{ behaviorContractId }] });
  const chat = slice('openai.chat-completions', 'synthetic.chat');
  const messages = slice('anthropic.messages', 'synthetic.messages');
  const mixed = { groupId: 'mixed', ...group('openai.responses', ['a', 'b', 'c']), operations: [chat, messages], capabilities: ['files', 'tools'],
    routing: { maxTotalNativeAttempts: 2 }, totalNativeAttemptCeiling: 2 };
  const compiled = {
    deploymentGroups: [mixed],
    deployments: ['a', 'b', 'c'].map((id) => ({ ...deployment(id), operations: [id === 'b' ? messages : chat], limits: { maxNativeAttempts: 1 } })),
    behaviorContractDefinitions: [{ behaviorContractId: 'synthetic.chat', capabilityId: 'files' }, { behaviorContractId: 'synthetic.messages', capabilityId: 'tools' }],
  };
  assert.deepEqual(onOneWire(compiled).deploymentGroups, []);
  assert.deepEqual(onOneWire(compiled, messages.providerDialectId).deploymentGroups, [
    { ...mixed, deploymentIds: ['b'], operations: [messages], capabilities: ['tools'], routing: { maxTotalNativeAttempts: 1 }, totalNativeAttemptCeiling: 1 },
  ]);
  assert.deepEqual(onOneWire(compiled, chat.providerDialectId).deploymentGroups, [
    { ...mixed, deploymentIds: ['a', 'c'], operations: [chat], capabilities: ['files'] },
  ]);
});

describe('servedOnEveryDialect', () => {
  const everywhere = deployment('synthetic--served-everywhere');
  const chatOnly = deployment('synthetic--chat-only');
  const compiled = {
    deploymentGroups: [
      ...GENERATION_DIALECTS.map((dialect) => group(dialect, [everywhere.deploymentId])),
      group(GENERATION_DIALECTS[0]!, [chatOnly.deploymentId]),
    ],
  };

  it('admits a deployment with a Group on every generation dialect', () => {
    assert.equal(servedOnEveryDialect(compiled, everywhere), true);
  });

  it('refuses a deployment served on fewer dialects, so it never becomes a differential template', () => {
    assert.equal(servedOnEveryDialect(compiled, chatOnly), false);
  });

  it('counts a Group that spans several deployments, not only a sole member', () => {
    const shared = deployment('synthetic--shared');
    const spanning = { deploymentGroups: GENERATION_DIALECTS.map((dialect) => group(dialect, [everywhere.deploymentId, shared.deploymentId])) };
    assert.equal(servedOnEveryDialect(spanning, shared), true);
  });

  it('takes the dialect list it is given', () => {
    assert.equal(servedOnEveryDialect(compiled, chatOnly, [GENERATION_DIALECTS[0]!]), true);
  });
});

describe('takesResponsesReasoning', () => {
  const REASONING = 'behavior.openai.responses.reasoning.v1';
  const operationId = 'synthetic.operation.responses';
  const providerDialectId = 'openai.responses';
  const deploymentId = 'synthetic--member';
  const responsesGroup = { groupId: 'synthetic.responses', deploymentIds: [deploymentId], operations: [{ operationId, providerDialectId }] };
  const member = (bindings: readonly string[], onOperation = operationId) => ({
    deploymentId,
    enabled: true,
    operations: [{ operationId: onOperation, providerDialectId, effectiveBehaviorBindings: bindings.map((behaviorContractId) => ({ behaviorContractId })) }],
  });

  it('admits a member that binds Responses reasoning on the Group operation', () => {
    assert.equal(takesResponsesReasoning(responsesGroup, member([REASONING])), true);
  });

  it('refuses a member that binds no Responses reasoning, so the replayed encrypted item has a home', () => {
    assert.equal(takesResponsesReasoning(responsesGroup, member(['behavior.openai.responses.text.v1'])), false);
  });

  it('refuses a member whose reasoning binding is on another operation', () => {
    assert.equal(takesResponsesReasoning(responsesGroup, member([REASONING], 'synthetic.operation.chat')), false);
  });
});

describe('pickChatTemplate', () => {
  const chat = 'openai.chat-completions';
  const host = (deploymentId: string, bindings: number) => ({ deploymentId, providerId: 'synthetic-host', enabled: true,
    operations: [{ providerDialectId: chat, effectiveBehaviorBindings: Array.from({ length: bindings }, (_, index) => ({ behaviorContractId: `synthetic.${index}` })) }] });
  const everywhere = (deploymentId: string) => GENERATION_DIALECTS.map((dialect) => group(dialect, [deploymentId]));

  it('takes the deployment served on every dialect that binds the most, whatever its provider', () => {
    const narrow = host('synthetic--a-chat-only', 9);
    const fewer = host('synthetic--b-fewer', 2);
    const most = host('synthetic--c-most', 5);
    const compiled = { deployments: [narrow, fewer, most], deploymentGroups: [group(chat, [narrow.deploymentId]), ...everywhere(fewer.deploymentId), ...everywhere(most.deploymentId)] };
    assert.equal(pickChatTemplate(compiled)?.deploymentId, most.deploymentId);
  });

  it('breaks a tie by deployment id, not catalogue order', () => {
    const later = host('synthetic--b', 3);
    const earlier = host('synthetic--a', 3);
    const compiled = { deployments: [later, earlier], deploymentGroups: [...everywhere(later.deploymentId), ...everywhere(earlier.deploymentId)] };
    assert.equal(pickChatTemplate(compiled)?.deploymentId, earlier.deploymentId);
  });
});

describe('pickOpenAiTemplate', () => {
  const chat = 'openai.chat-completions';
  const openai = (deploymentId: string) => ({ deploymentId, providerId: 'openai', enabled: true, operations: [{ providerDialectId: chat }] });
  const narrow = openai('synthetic--openai-chat-only');
  const wide = openai('synthetic--openai-everywhere');
  // The narrow deployment comes first, so a template picked without the
  // every-dialect half would be the one that cannot carry a differential.
  const compiled = {
    deployments: [narrow, wide],
    deploymentGroups: [group(chat, [narrow.deploymentId]), ...GENERATION_DIALECTS.map((dialect) => group(dialect, [wide.deploymentId]))],
  };

  it('skips the first match and takes the one served on every dialect', () => {
    assert.equal(pickOpenAiTemplate(compiled, chat)?.deploymentId, wide.deploymentId);
  });

  it('takes nothing when no OpenAI deployment of that protocol is served on every dialect', () => {
    assert.equal(pickOpenAiTemplate({ ...compiled, deployments: [narrow], deploymentGroups: [group(chat, [narrow.deploymentId])] }, chat), undefined);
  });

  it('ignores another provider serving the same protocol', () => {
    const other = { ...wide, deploymentId: 'synthetic--other-everywhere', providerId: 'synthetic-host' };
    const groups = GENERATION_DIALECTS.map((dialect) => group(dialect, [other.deploymentId]));
    assert.equal(pickOpenAiTemplate({ deployments: [other], deploymentGroups: groups }, chat), undefined);
  });
});

describe('pickSpanningResponsesGroup', () => {
  const responses = 'openai.responses';
  const REASONING = 'behavior.openai.responses.reasoning.v1';
  const CONTINUATION = 'behavior.openai.responses.provider-state-continuation.v1';
  const operationId = 'synthetic.operation.responses';
  const host = (deploymentId: string, continuationDomainId: string, bindings: readonly string[]) => ({
    deploymentId, enabled: true,
    operations: [{ operationId, providerDialectId: responses, continuationDomainId, effectiveBehaviorBindings: bindings.map((behaviorContractId) => ({ behaviorContractId })) }],
  });
  const responsesGroup = (groupId: string, deploymentIds: readonly string[]) => ({
    groupId, enabled: true, clientDialectId: responses, operations: [{ operationId, providerDialectId: responses }], deploymentIds,
  });
  const quiet = host('synthetic--quiet', 'domain-a', ['behavior.openai.responses.text.v1']);
  const loudA = host('synthetic--loud-a', 'domain-a', [REASONING, CONTINUATION]);
  const loudB = host('synthetic--loud-b', 'domain-b', [REASONING, CONTINUATION]);

  it('skips a two-domain Group whose member takes no Responses reasoning', () => {
    // The unreasoning Group comes first, so a pick without the reasoning half takes it.
    const compiled = {
      deployments: [quiet, loudA, loudB],
      deploymentGroups: [
        responsesGroup('synthetic-g-quiet', [quiet.deploymentId, loudB.deploymentId]),
        responsesGroup('synthetic-g-loud', [loudA.deploymentId, loudB.deploymentId]),
      ],
    };
    assert.equal(pickSpanningResponsesGroup(compiled, responses)?.groupId, 'synthetic-g-loud');
  });

  it('skips a two-domain Group whose member keeps canonical history alone', () => {
    // The member takes reasoning but no encrypted reasoning back, so it answers the replay with the refusal.
    const historyOnly = host('synthetic--history-only', 'domain-c', [REASONING]);
    assert.equal(takesProviderStateContinuation(responsesGroup('synthetic-g', [historyOnly.deploymentId]), historyOnly), false);
    const compiled = {
      deployments: [historyOnly, loudA, loudB],
      deploymentGroups: [
        responsesGroup('synthetic-g-history', [loudA.deploymentId, historyOnly.deploymentId]),
        responsesGroup('synthetic-g-loud', [loudA.deploymentId, loudB.deploymentId]),
      ],
    };
    assert.equal(pickSpanningResponsesGroup(compiled, responses)?.groupId, 'synthetic-g-loud');
  });

  it('refuses a Group whose two members share one continuation domain', () => {
    const sameDomain = host('synthetic--loud-c', 'domain-a', [REASONING, CONTINUATION]);
    const compiled = { deployments: [loudA, sameDomain], deploymentGroups: [responsesGroup('synthetic-g-same', [loudA.deploymentId, sameDomain.deploymentId])] };
    assert.equal(pickSpanningResponsesGroup(compiled, responses), undefined);
  });

  it('refuses a Group with one member and a Group with three', () => {
    const third = host('synthetic--loud-d', 'domain-c', [REASONING, CONTINUATION]);
    const compiled = {
      deployments: [loudA, loudB, third],
      deploymentGroups: [responsesGroup('synthetic-g-one', [loudA.deploymentId]), responsesGroup('synthetic-g-three', [loudA.deploymentId, loudB.deploymentId, third.deploymentId])],
    };
    assert.equal(pickSpanningResponsesGroup(compiled, responses), undefined);
  });
});
