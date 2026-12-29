import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createRouter, defineProvider, extractRouterErrorData, ProviderError, respond, streamResponse, type ProviderErrorData } from '../index.js';
import { FidelityError } from '../ir/errors.js';
import type { FidelityIssue } from '../ir/fidelity-types.js';
import { walkFailure } from './walk-failure.js';

const MESSAGES = { noRoutes: 'no routes', allFailed: 'all failed' };
const unavailable = (model: string): ProviderErrorData => ({ kind: 'Provider', subkind: 'ServiceUnavailable', provider: 'fixture', model, message: `${model} is down` });
const attempt = (model: string) => ({ route: { provider: 'fixture', model }, error: unavailable(model), durationMs: 0, startedAt: 'fixture' });
const issue = (path: string): FidelityIssue => ({ path, feature: 'fixture', fidelity: 'unsupported' });
const UNSERVED = {
  continuation: { references: [] }, eligibleCandidates: 0, unsupportedCandidates: [], unavailablePaths: [],
  lastError: undefined, failedRouteIndexes: new Set<number>(), attempts: [],
};
const target = { originDeploymentId: 'a', providerProfileId: 'fixture:test', provider: 'fixture', continuationDomain: 'a', model: 'a' };

test('a call whose leased target no route could serve names the lease, before any refusal', () => {
  const error = walkFailure({ ...UNSERVED, continuation: { references: [], target }, unsupportedCandidates: [issue('$.tools')], unavailablePaths: ['$.tools'] }, MESSAGES);
  assert.ok(error instanceof FidelityError);
  assert.deepEqual(error.issues.map(({ code, relatedPaths }) => [code, relatedPaths]), [['router.continuation.affinity_unavailable', ['$.tools']]]);
});

test('a call every route refused lists each refusal once', () => {
  const error = walkFailure({ ...UNSERVED, unsupportedCandidates: [issue('$.tools'), issue('$.tools'), issue('$.input')] }, MESSAGES);
  assert.ok(error instanceof FidelityError);
  assert.deepEqual(error.issues.map(({ path }) => path), ['$.tools', '$.input']);
});

test('a call that tried nothing has no routes', () => {
  assert.partialDeepStrictEqual(extractRouterErrorData(walkFailure(UNSERVED, MESSAGES)), { kind: 'Configuration', message: 'no routes' });
});

test('one failed route keeps its own error however often it was retried, and several are listed', () => {
  const failed = { ...UNSERVED, eligibleCandidates: 2, lastError: unavailable('b') };
  const once = walkFailure({ ...failed, failedRouteIndexes: new Set([1]), attempts: [attempt('b'), attempt('b')] }, MESSAGES);
  assert.deepEqual(extractRouterErrorData(once), unavailable('b'));
  const attempts = [attempt('a'), attempt('b')];
  const several = walkFailure({ ...failed, failedRouteIndexes: new Set([0, 1]), attempts }, MESSAGES);
  assert.deepEqual(extractRouterErrorData(several), { kind: 'AllRoutesFailed', message: 'all failed', attempts });
});

test('respond and streamResponse each say in their own words that all routes failed', async () => {
  const down = defineProvider({
    name: 'fixture', capabilities: [],
    async chat({ model }) { throw new ProviderError(unavailable(model)); },
    async invoke({ model }) { throw new ProviderError(unavailable(model)); },
    async *streamEvents({ model }) { throw new ProviderError(unavailable(model)); },
  });
  const router = createRouter({ routes: [{ provider: down, model: 'a' }, { provider: down, model: 'b' }], retries: { maxAttempts: 1 } });
  const request = { model: 'group', input: 'Hi' };
  await assert.rejects(() => respond(router, request), { message: 'All 2 canonical provider routes failed after 2 attempts' });
  await assert.rejects(async () => { for await (const event of streamResponse(router, request)) assert.fail(event.event.type); }, { message: 'All 2 canonical provider streams failed before first public event' });
});
