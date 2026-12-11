import { validateFixtureCompiled as validateCompiledProviderConfiguration } from './compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { compileTestWithGroups, withXaiFileRoute, XAI_CHAT_GROUP as CHAT, XAI_FILE_GROUP as FILES, XAI_FILE_ROUTE as ROUTE } from './capability-routes.fixtures.js';
import { referencedGroupIds } from './group-references.js';
import type { DeploymentGroup } from './schemas.js';

// The test catalogue's xAI Chat Group, with a file route added.
const compileWith = (edit: (groups: DeploymentGroup[]) => DeploymentGroup[] = (groups) => groups) => compileTestWithGroups((groups) => edit(withXaiFileRoute(groups)));

const routing = (groupId: string, capabilityRoutes: DeploymentGroup['routing']['capabilityRoutes']) => (groups: DeploymentGroup[]) => groups.map((group) => {
  if (group.groupId !== groupId) return group;
  const { capabilityRoutes: _current, ...rest } = group.routing;
  return { ...group, routing: capabilityRoutes === undefined ? rest : { ...rest, capabilityRoutes } };
});

test('a capability route compiles, names its target as reached, and survives standalone validation', () => {
  const compiled = compileWith();
  assert.deepEqual(compiled.deploymentGroups.find((group) => group.groupId === CHAT)?.routing.capabilityRoutes, [ROUTE]);
  const target = compiled.deploymentGroups.find((group) => group.groupId === FILES)!;
  assert.equal(target.addressable, false);
  assert.ok(target.capabilities.includes('input.file'));
  assert.ok(referencedGroupIds(compiled).has(FILES));
  assert.equal(validateCompiledProviderConfiguration(compiled).contentDigest, compiled.contentDigest);
});

test('a capability route reaches only the same model on the same interface, through a Group nothing else addresses', () => {
  const groups = compileWith().deploymentGroups;
  // Another model's Chat Group, which reads no files either.
  const other = groups.find((group) => group.groupId !== CHAT && group.clientDialectId === 'openai.chat-completions'
    && group.addressable !== false && group.projectionContract.continuationPolicyId === 'canonical-history' && !group.capabilities.includes('input.file'))!;
  const refuse = (edit: (groups: DeploymentGroup[]) => DeploymentGroup[], message: RegExp) => assert.throws(() => compileWith(edit), message);
  refuse(routing(CHAT, [{ ...ROUTE, groupId: 'missing-group' }]), /routes input\.file to unknown Group missing-group/);
  refuse(routing(CHAT, [ROUTE, ROUTE]), /Duplicate capability route in Public exposure Group xai-fixture-xai-chat-chat input\.file/);
  refuse(routing(CHAT, [{ ...ROUTE, groupId: 'xai-fixture-xai-chat-responses' }]), /must be reached only through the route/);
  refuse(routing(CHAT, [{ ...ROUTE, capabilityId: 'input.image' }]), /routes input\.image, which its own members must lack/);
  refuse((groups) => routing(other.groupId, [ROUTE])(routing(CHAT, undefined)(groups)), /which is not the same model on the same interface/);
  // A target routes no further, and a Group without an address routes nothing.
  refuse(routing(FILES, [ROUTE]), /routes input\.file to Group xai-fixture-xai-chat-chat-file-input, which must be reached only through the route/);
  refuse((groups) => routing(FILES, [ROUTE])(routing(CHAT, undefined)(groups)), /xai-fixture-xai-chat-chat-file-input has no address to route from/);
  refuse((groups) => groups.map((group) => (group.groupId === FILES ? { ...group, enabled: false } : group)), /routes input\.file to disabled Group/);
  // A Responses client's history can live with the router, so it never routes.
  refuse(routing('xai-fixture-xai-chat-responses', [ROUTE]), /routes requests whose history the router keeps/);
  // Without the route nothing reaches the target.
  refuse(routing(CHAT, undefined), /Unreachable Deployment Group xai-fixture-xai-chat-chat-file-input/);
});

test('a provider availability route retains both transports under the same model and client API', () => {
  const alternate = (target: string) => (groups: DeploymentGroup[]) => routing(CHAT, undefined)(withXaiFileRoute(groups)).map((group) =>
    group.groupId === CHAT ? { ...group, routing: { ...group.routing, whenUnavailableGroupId: target } } : group);
  const compiled = compileTestWithGroups(alternate(FILES));
  assert.equal(compiled.deploymentGroups.find((group) => group.groupId === CHAT)?.routing.whenUnavailableGroupId, FILES);
  assert.ok(referencedGroupIds(compiled).has(FILES));
  assert.equal(validateCompiledProviderConfiguration(compiled).contentDigest, compiled.contentDigest);
  assert.throws(() => compileTestWithGroups(alternate(CHAT)), /must be reached only through the route/);
  assert.throws(() => compileTestWithGroups(alternate('missing-group')), /routes unavailable provider to unknown Group/);
});
