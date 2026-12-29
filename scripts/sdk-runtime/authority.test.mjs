import assert from 'node:assert/strict';
import { test } from 'vitest';
import { REPLAY_TIME_MS, agenticCells, orderedCells, orderedQualificationAuthority, pinnedCells, recordedOrderAuthority, singletonQualificationAuthority, qualificationAuthority } from './authority.mjs';
import { cellId } from './live-cell.mjs';
import { consume } from './parity.mjs';
import { nativeFixture, responseText, streamText } from './fixtures.mjs';
const subprocessEnv = { ...process.env };
delete subprocessEnv.NODE_TEST_CONTEXT;

test('qualification reaches each deployment operation without changing deployed authority', async () => {
  const { authority, cells, skipped, sourceDigest } = await qualificationAuthority();
  const operations = authority.deployments.filter((deployment) => deployment.enabled)
    .flatMap((deployment) => deployment.operations.map((operation) => ({ deployment, operation })));
  const key = ({ deploymentId, operationId }) => `${deploymentId}/${operationId}`;
  // Every operation is qualified, or skipped because no client speaks its provider dialect.
  const unspoken = ({ operation }) => !authority.deploymentGroups.some((group) => group.clientDialectId === operation.providerDialectId);
  const reason = (entry) => (unspoken(entry) ? 'no-public-client-dialect' : undefined);
  assert.deepEqual(cells.map(key), operations.filter((entry) => reason(entry) === undefined).map(({ deployment, operation }) => key({ deploymentId: deployment.deploymentId, operationId: operation.operationId })));
  assert.deepEqual(skipped, operations.filter((entry) => reason(entry) !== undefined).map((entry) => ({ deploymentId: entry.deployment.deploymentId, operationId: entry.operation.operationId, reason: reason(entry) })));
  // An operation that signs each request is qualified too, unless no client speaks its dialect, and its cell names the companions the signer reads beside the key.
  const signing = operations.filter((entry) => entry.operation.authProfile?.type === 'aws-sigv4' && reason(entry) === undefined);
  assert.ok(signing.length > 0);
  for (const { deployment, operation } of signing) {
    const cell = cells.find((candidate) => candidate.deploymentId === deployment.deploymentId && candidate.operationId === operation.operationId);
    assert.deepEqual(cell?.companions?.required, [operation.authProfile.accessKeyIdReference]);
  }
  assert.notEqual(authority.contentDigest, sourceDigest);
  assert.ok(cells.length > 0);
});

test('a model several providers serve gets one pinned cell per provider on each of its API formats', async () => {
  const { authority, cells } = await qualificationAuthority();
  const pinned = pinnedCells(authority, cells);
  const groupOf = (id) => authority.deploymentGroups.find((group) => group.groupId === id);
  const providersOf = (group) => group.deploymentIds.map((id) => authority.deployments.find((deployment) => deployment.deploymentId === id)).filter((deployment) => deployment?.enabled).map((deployment) => deployment.providerId);
  assert.equal(new Set(pinned.map((cell) => cell.key)).size, pinned.length, 'pinned cell ids are unique');
  for (const cell of pinned) {
    // The Group's address, in the Group's API format, pinned to one provider of it.
    const group = groupOf(cell.pin.groupId);
    assert.deepEqual([cell.alias, cell.clientDialect, cell.pin.providers], [group.publicModelId, group.clientDialectId, [cell.providerId]]);
    assert.ok(group.deploymentIds.includes(cell.deploymentId));
    assert.equal(cellId('typescript', 'create', cell.key), `typescript/create/pinned/${cell.providerId}/${cell.clientDialect}/${cell.deploymentId}`);
  }
  // A provider pinned on one API format of a model is pinned on every format its deployment serves the model on.
  const eligible = (group, cell) => group.enabled && group.addressable !== false && group.publicModelId === cell.alias && group.deploymentIds.includes(cell.deploymentId)
    && new Set(providersOf(group)).size >= 2 && providersOf(group).filter((provider) => provider === cell.providerId).length === 1;
  for (const cell of pinned) {
    const formats = pinned.filter((other) => other.alias === cell.alias && other.deploymentId === cell.deploymentId).map((other) => other.clientDialect).sort();
    assert.deepEqual(formats, authority.deploymentGroups.filter((group) => eligible(group, cell)).map((group) => group.clientDialectId).sort());
  }
  assert.ok(pinned.some((cell) => cell.clientDialect !== cell.dialect), 'some pinned calls cross a translation to the provider\'s own API');
});

test('a model several providers serve gets an ordered cell for its catalogue order and one for the reversed caller order', async () => {
  const { authority, cells } = await qualificationAuthority();
  const ordered = orderedCells(authority, cells, 0);
  const deployment = (id) => authority.deployments.find((candidate) => candidate.deploymentId === id);
  const membersOf = (group) => group.deploymentIds.map(deployment).filter((member) => member?.enabled);
  const models = new Set(authority.deploymentGroups.filter((group) => group.enabled && group.addressable !== false && !group.publicModelId.startsWith('sdk-qualification-')
    && new Set(membersOf(group).map((member) => member.providerId)).size >= 2).map((group) => group.publicModelId));
  assert.ok(models.size > 0);
  assert.equal(new Set(ordered.map((cell) => cell.key)).size, ordered.length, 'ordered cell ids are unique');
  for (const alias of models) {
    const pair = ordered.filter((cell) => cell.alias === alias);
    assert.deepEqual(pair.map((cell) => cell.key.split('/')[1]), ['default', 'caller'], alias);
    const [catalogue, caller] = pair;
    // Both call the model's address through one of its Groups, unpinned.
    assert.equal(catalogue.order.groupId, caller.order.groupId);
    const group = authority.deploymentGroups.find((candidate) => candidate.groupId === catalogue.order.groupId);
    assert.deepEqual([group.publicModelId, catalogue.clientDialect, catalogue.pin, catalogue.operations], [alias, group.clientDialectId, undefined, ['create']]);
    const members = membersOf(group);
    const providers = [...new Set(members.map((member) => member.providerId))];
    // The catalogue's order reaches its first member; the reversed order the first member of the provider listed last.
    assert.equal(catalogue.order.providers, undefined);
    assert.equal(catalogue.deploymentId, members[0].deploymentId);
    assert.deepEqual(caller.order.providers, [...providers].reverse());
    assert.equal(caller.deploymentId, members.find((member) => member.providerId === providers.at(-1)).deploymentId);
    assert.notEqual(caller.providerId, catalogue.providerId, 'the reversed order starts on another provider');
    for (const cell of pair) assert.ok(orderedQualificationAuthority(authority, cell).deploymentGroups.some((candidate) => candidate.groupId === group.groupId));
  }
  // A provider with two deployments in the Group is reached at its first.
  const doubled = ordered.find((cell) => {
    const group = authority.deploymentGroups.find((candidate) => candidate.groupId === cell.order.groupId);
    return membersOf(group).filter((member) => member.providerId === cell.providerId).length > 1;
  });
  if (doubled !== undefined) {
    const group = authority.deploymentGroups.find((candidate) => candidate.groupId === doubled.order.groupId);
    assert.equal(doubled.deploymentId, membersOf(group).find((member) => member.providerId === doubled.providerId).deploymentId);
  }
});

test('ordered cells follow the retirement window and reverse the effective order', () => {
  const deployments = ['a', 'b', 'c'].map((id) => ({ deploymentId: id, providerId: id, enabled: true,
    ...(id === 'a' ? { deprecatedAt: '2027-01-22' } : {}) }));
  const cells = deployments.map((row) => ({ ...row, dialect: 'chat' }));
  const authority = { deployments, deploymentGroups: [{ groupId: 'example', publicModelId: 'example/model', clientDialectId: 'chat',
    routingStrategy: { routingStrategyId: 'routing.ordered.v1' }, enabled: true, deploymentIds: ['a', 'b', 'c'] }] };
  const boundary = Date.UTC(2027, 0, 8);
  assert.deepEqual(orderedCells(authority, cells, boundary - 1).map((cell) => cell.deploymentId), ['a', 'c']);
  const [current, reversed] = orderedCells(authority, cells, boundary);
  assert.equal(current.deploymentId, 'b');
  assert.deepEqual(reversed.order.providers, ['a', 'c', 'b']);
});

test('a recorded member order is restored over the catalogue order, and an order of other members is refused', async () => {
  const { authority, cells } = await qualificationAuthority();
  // A Group takes its continuation domain from its first member, so only hosts that share one can be reordered.
  const domain = new Map(cells.map((candidate) => [candidate.deploymentId, candidate.continuationDomainId]));
  const group = orderedCells(authority, cells, REPLAY_TIME_MS).map((cell) => authority.deploymentGroups.find((candidate) => candidate.groupId === cell.order.groupId))
    .find((candidate) => new Set(candidate.deploymentIds.map((id) => domain.get(id))).size === 1);
  assert.ok(group, 'a multi-provider Group whose hosts share a continuation domain');
  const recorded = [...group.deploymentIds].reverse();
  const restored = recordedOrderAuthority(authority, group.groupId, recorded);
  assert.deepEqual(restored.deploymentGroups.find((candidate) => candidate.groupId === group.groupId).deploymentIds, recorded);
  assert.deepEqual(group.deploymentIds, [...recorded].reverse(), 'the source authority keeps its order');
  assert.throws(() => recordedOrderAuthority(authority, group.groupId, recorded.slice(1)), /own members/u);
});

test('base dependency scopes preserve public dispatch and refuse a substituted deployment', async () => {
  const { authority, cells } = await qualificationAuthority();
  const cell = cells.find((candidate) => candidate.dialect === 'openai.chat-completions');
  assert.ok(cell);
  const scoped = singletonQualificationAuthority(authority, cell);
  assert.deepEqual(scoped.revisionInputs, authority.revisionInputs, 'registry identities remain exact');
  assert.equal(scoped.modelGroups, undefined, 'explicit qualification authority must not carry installed routers');
  for (const field of ['deploymentGroups', 'deployments']) {
    const identity = field === 'deployments' ? 'deploymentId' : 'groupId';
    for (const row of scoped[field]) assert.deepEqual(row, authority[field].find((source) => source[identity] === row[identity]));
  }
  const credentials = Object.fromEntries(cells.map((candidate) => [candidate.credential, 'fixture-provider-key']));
  for (const operation of ['responses.create', 'responses.stream']) {
    const streamed = operation.endsWith('.stream');
    const output = await consume('typescript', {
      authority: scoped, credentials, operation,
      input: { model: cell.alias, input: 'Fixture ready.', store: false },
      fixtures: [nativeFixture(cell, streamed)],
    });
    assert.equal(output.ok, true, JSON.stringify(output.error));
    assert.equal(output.requests.length, 1);
    assert.equal(output.requests[0].body.model, cell.upstreamModelId);
    assert.equal(streamed ? streamText(output.result) : responseText(output.result), 'ready λ');
  }
  const other = authority.deployments.find((deployment) => deployment.deploymentId !== cell.deploymentId);
  assert.ok(other);
  assert.throws(() => singletonQualificationAuthority(authority, { ...cell, deploymentId: other.deploymentId }), /singleton cell cannot change deployment selection/);
  const original = authority.deployments.find((deployment) => deployment.deploymentId === cell.deploymentId);
  scoped.deployments.find((deployment) => deployment.deploymentId === cell.deploymentId).wireModelId = 'caller-mutated';
  assert.notEqual(original.wireModelId, 'caller-mutated', 'scoped caller mutations cannot change source authority');
});

test('a handoff leaves out a host whose bindings refuse its adaptive thinking at its effort', () => {
  const adaptive = (effortDomain, modeDomain = 'domain.test.mode') => ({ behaviorContractId: 'behavior.anthropic.messages.adaptive-reasoning.v1', parameterBindings: [
    ...(effortDomain === undefined ? [] : [{ parameterId: 'reasoning.effort', parameterDomainId: effortDomain }]),
    { parameterId: 'reasoning.mode', parameterDomainId: modeDomain },
  ] });
  const tools = { behaviorContractId: 'behavior.anthropic.messages.function-roundtrip.v1', parameterBindings: [] };
  const hosts = {
    'host-a': [tools, adaptive('domain.test.effort-high')],
    'host-b': [tools, adaptive('domain.test.effort-high')],
    // Accepts every effort and ignores it, so it binds none.
    'host-c': [tools],
    // Binds adaptive thinking, but not at the handoff's effort.
    'host-d': [tools, adaptive('domain.test.effort-low')],
    // Binds the handoff's effort, but not adaptive mode.
    'host-e': [tools, adaptive('domain.test.effort-high', 'domain.test.mode-other')],
    // Binds adaptive mode with no effort.
    'host-f': [tools, adaptive(undefined)],
  };
  const deployments = Object.keys(hosts).map((providerId) => ({ deploymentId: `${providerId}--test-model`, providerId, enabled: true }));
  const authority = {
    deploymentGroups: [{ groupId: 'test-group', clientDialectId: 'anthropic.messages', publicModelId: 'test/model', enabled: true, deploymentIds: deployments.map((deployment) => deployment.deploymentId) }],
    deployments,
    parameterDomainDefinitions: [
      { parameterDomainId: 'domain.test.effort-high', domain: { kind: 'enum', values: ['low', 'high'] } },
      { parameterDomainId: 'domain.test.effort-low', domain: { kind: 'enum', values: ['low'] } },
      { parameterDomainId: 'domain.test.mode', domain: { kind: 'enum', values: ['adaptive'] } },
      { parameterDomainId: 'domain.test.mode-other', domain: { kind: 'enum', values: ['enabled'] } },
    ],
  };
  const cells = deployments.map(({ deploymentId, providerId }) => ({ deploymentId, providerId, dialect: 'anthropic.messages', continuationDomainId: 'domain.test.continuation', alias: deploymentId, behaviorBindings: hosts[providerId] }));
  const handoffs = agenticCells(authority, cells).filter((cell) => cell.scenario === 'handoff');
  assert.equal(handoffs.length, 1);
  assert.deepEqual(handoffs[0].hops.map((hop) => hop.providerId), ['host-a', 'host-b']);
  // With one serving host left there is no handoff.
  const alone = agenticCells(authority, cells.map((cell) => cell.providerId === 'host-b' ? { ...cell, behaviorBindings: [tools] } : cell));
  assert.equal(alone.filter((cell) => cell.scenario === 'handoff').length, 0);
});

test('agentic cells cover each tool-capable provider and explicit-selection Chat deployment and hand off within one continuation domain', async () => {
  const { authority, cells } = await qualificationAuthority();
  const agentic = agenticCells(authority, cells);
  assert.equal(new Set(agentic.map((cell) => cell.key)).size, agentic.length);
  const toolCapable = cells.filter((cell) => cell.behaviorBindings.some((binding) => binding.behaviorContractId.includes('function-roundtrip')));
  const own = agentic.filter((cell) => cell.scenario === 'tool-loop' && cell.pin === undefined);
  const explicitIds = authority.deployments.filter((deployment) => deployment.enabled && deployment.operations.some((op) =>
    op.providerDialectId === 'openai.chat-completions' && op.requiresExplicitToolChoice && op.effectiveBehaviorBindings.some((b) => b.behaviorContractId.includes('function-roundtrip')))).map((deployment) => deployment.deploymentId);
  assert.deepEqual(own.filter((cell) => cell.requiresExplicitToolChoice).map((cell) => cell.deploymentId).sort(), explicitIds.sort());
  assert.deepEqual(new Set(own.map((cell) => cell.providerId)), new Set(toolCapable.map((cell) => cell.providerId)));
  for (const [provider, members] of Map.groupBy(toolCapable, (cell) => cell.providerId)) {
    const loops = own.filter((cell) => cell.providerId === provider);
    assert.ok(loops.filter((cell) => !cell.requiresExplicitToolChoice).length <= 1);
    assert.equal(Math.max(...loops.map((cell) => cell.limits?.contextWindowTokens ?? 0)), Math.max(...members.map((cell) => cell.limits?.contextWindowTokens ?? 0)));
  }
  for (const cell of agentic.filter((candidate) => candidate.scenario === 'handoff')) {
    assert.ok(new Set(cell.hops.map((hop) => hop.providerId)).size >= 2);
    assert.equal(new Set(cell.hops.map((hop) => hop.continuationDomainId)).size, 1);
    assert.ok(cell.hops.every((hop) => hop.pin.groupId === cell.pin.groupId && hop.clientDialect === 'anthropic.messages'));
  }
  assert.ok(agentic.every((cell) => cell.operations.length === 1 && cell.operations[0] === 'agent'));
});
