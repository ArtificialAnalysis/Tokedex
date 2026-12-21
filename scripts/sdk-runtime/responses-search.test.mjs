import { singleWireOperation } from '../../typescript/packages/provider-configuration/dist/group-operations.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { afterAll, test } from 'vitest';
import { validateCatalogueFile } from '../../typescript/packages/provider-configuration/dist/catalogue-file.js';
import { cataloguePath, fixtureCredentials, retainAuthorityClosure } from './authority.mjs';
import { nativeFixture, responseText } from './fixtures.mjs';
import { consumeGateway } from './gateway-consumer.mjs';
import { SURFACES } from './live-cell.mjs';
import { closeConsumers, consume } from './parity.mjs';

const { compiled } = validateCatalogueFile(JSON.parse(await readFile(cataloguePath, 'utf8')));
const group = compiled.deploymentGroups.find((candidate) => {
  const operation = singleWireOperation(candidate);
  return candidate.enabled && candidate.discovery.listed && candidate.clientDialectId === 'openai.responses'
    && candidate.deploymentIds.length === 1
    && operation.providerDialectId === 'google.generate-content' && !operation.authProfile?.tokenEndpoint
    && ['translate-cached-web-search', 'translate-hosted-web-search'].every((id) =>
      operation.fidelityAdmission.degradationDecisions.some(({ degradationId }) => degradationId === id));
});
assert.ok(group, 'a listed Responses model with both Google Search translations');
const deployment = compiled.deployments.find(({ deploymentId }) => deploymentId === group.deploymentIds[0]);
const authority = retainAuthorityClosure(compiled, [group.groupId]);
const credentials = fixtureCredentials({ deployments: [deployment] }, 'fixture-key');
const uri = 'https://example.org/rfc';
const answer = 'HTTP Semantics';
const query = 'RFC 9110';
const search = { toolType: 'GOOGLE_SEARCH_WEB', id: 'search' };
const { json } = nativeFixture({ ...deployment, dialect: singleWireOperation(group).providerDialectId }, false, answer);
const candidate = json.candidates[0];
candidate.content.parts.unshift(
  { toolCall: { ...search, args: { queries: [query] } } },
  { toolResponse: { ...search, response: {} } },
);
candidate.groundingMetadata = {
  webSearchQueries: [query],
  groundingChunks: [{ web: { uri, title: answer } }],
  groundingSupports: [{ segment: { partIndex: 2, text: answer, endIndex: answer.length }, groundingChunkIndices: [0] }],
};

afterAll(closeConsumers);

for (const surface of SURFACES) {
  test(`${surface} discloses Responses search translation to Google and returns grounded results`, async () => {
    for (const cached of [true, false]) {
      const tool = cached ? { type: 'web_search', external_web_access: false } : { type: 'web_search' };
      const input = { model: group.publicModelId, input: 'Search for the title of RFC 9110 and cite it.', tools: [tool] };
      const run = (operation, fidelity, fixtures) => {
        const command = { authority, credentials, operation, input, fixtures };
        return surface === 'gateway'
          ? consumeGateway({ ...command, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } })
          : consume(surface, { ...command, fidelity, observeFidelity: true });
      };
      const rejected = await run('native.responses.create', 'strict', []);
      assert.equal(rejected.ok, false);
      assert.equal(rejected.requests.length, 0);
      for (const stream of [false, true]) {
        // The server tool can report a prompt-only total after generating its query.
        const frames = [
          { usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 } },
          { usageMetadata: { promptTokenCount: 3, totalTokenCount: 3 } },
          json,
        ];
        const fixture = stream ? { text: frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') } : { json };
        const output = await run(stream ? 'native.responses.stream' : 'native.responses.create', 'best_effort', [fixture]);
        assert.equal(output.ok, true, JSON.stringify(output.error));
        assert.equal(output.requests.length, 1);
        assert.deepEqual(output.requests[0].body.tools, [{ googleSearch: {} }]);
        assert.equal(output.requests[0].body.toolConfig.includeServerSideToolInvocations, true);
        const report = surface === 'gateway' ? output.fidelityReport : output.decisions.at(-1);
        const code = cached ? 'provider.degradation.responses.cached_search_as_live_search' : 'provider.degradation.hosted_web_search_translated';
        const change = report.degradations.find((item) => item.code === code);
        assert.ok(change, JSON.stringify(report));
        if (cached) assert.match(change.reason, /public web.*fees/u);
        const result = stream ? output.result.find((event) => event.type === 'response.completed').response : output.result;
        assert.equal(responseText(result), answer);
        const [call, message] = result.output;
        assert.equal(call.type, 'web_search_call');
        assert.equal(call.status, 'completed');
        assert.equal(call.action.query, query);
        assert.equal(call.action.sources[0].url, uri);
        assert.equal(message.content[0].annotations[0].url, uri);
      }
    }
  });
}
