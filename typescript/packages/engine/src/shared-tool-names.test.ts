import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { createInMemoryContinuationLeaseStore, FidelityError, type CanonicalResponseRequest, type OutputItem, type ToolDefinition } from '@tokedex/core/ir';
import { testCatalogueModelMetadata, testCatalogueRegistries } from '../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { testCatalogue } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import { CompiledGroupEngine } from './compiled-group-engine.js';
import { testStaticAuthentication } from './compiled-authentication.fixtures.js';
import { admitWithReviewedValidator } from './compiled-validator.fixtures.js';

// An API with no custom tools gets one as a function with a single string
// argument. The answer names a function either way, so the name is all that
// tells a custom tool's call from a function's.
const GEMINI = 'google.generate-content';
const fn = (name: string): ToolDefinition => ({ type: 'function', name, parameters: { type: 'object', properties: { city: { type: 'string' } } } });
const custom = (name: string): ToolDefinition => ({ type: 'custom', name });

let admitted: ReturnType<typeof admitWithReviewedValidator> | undefined;
const admittedCatalogue = () => (admitted ??= admitWithReviewedValidator(testCatalogue().compiled, {
  ...testCatalogueRegistries(testCatalogue()), modelMetadata: testCatalogueModelMetadata(testCatalogue()),
}));

/** One single-member Responses Group for each API that is sent a custom tool as a function. */
function groupsByApi() {
  const groups = new Map<string, string>();
  for (const group of testCatalogue().compiled.deploymentGroups) {
    if (!group.enabled || group.clientDialectId !== 'openai.responses' || group.deploymentIds.length !== 1 || group.operations.length !== 1) continue;
    const operation = singleWireOperation(group);
    if (!operation.fidelityAdmission.degradationDecisions.some((decision) => decision.when.semanticFeatureId === 'operational.custom-tool')) continue;
    if (!groups.has(operation.providerDialectId)) groups.set(operation.providerDialectId, group.publicModelId);
  }
  return groups;
}

function harness(answer: (stream: boolean) => Response) {
  const sent: string[] = [];
  const plan = admittedCatalogue();
  const engine = new CompiledGroupEngine(plan.input, plan.createComposition(), {
    now: () => Date.UTC(2026, 0, 2), authentication: testStaticAuthentication(),
    continuationStore: createInMemoryContinuationLeaseStore(), slotResolver: { resolve: () => 'fixture' },
    fetchImpl: async (url) => { sent.push(String(url)); return answer(String(url).includes('streamGenerateContent')); },
  });
  const output = async (publicModelId: string, tools: readonly ToolDefinition[], stream: boolean): Promise<readonly OutputItem[]> => {
    const address = { tenantId: 'production', clientDialectId: 'openai.responses', publicModelId } as const;
    const request: CanonicalResponseRequest = { model: publicModelId, input: 'Weather in Paris?', tools, store: false, stream, fidelity: 'best_effort' };
    const context = { ownerKey: 'test-owner', signal: new AbortController().signal };
    if (!stream) return (await engine.respond(address, request, context)).responses[0]!.output;
    const items: OutputItem[] = [];
    for await (const event of engine.stream(address, request, context)) {
      if ('event' in event && event.event.type === 'response.output_item.done') items.push(event.event.item);
    }
    return items;
  };
  return { sent, output };
}

const geminiCalls = (...calls: readonly { name: string; args: Record<string, unknown> }[]) => (stream: boolean) => {
  const body = { responseId: 'shared-names', modelVersion: 'fixture', candidates: [{ index: 0, finishReason: 'STOP',
    content: { role: 'model', parts: calls.map((call, index) => ({ functionCall: { id: `call-${index}`, ...call } })) } }],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
  return stream ? new Response(`data: ${JSON.stringify(body)}\n\n`, { headers: { 'content-type': 'text/event-stream' } }) : Response.json(body);
};

describe('tools that share a name where a custom tool is sent as a function', () => {
  for (const stream of [false, true]) {
    it(`refuses every tool that repeats a custom tool's name before a provider sees it, ${stream ? 'streamed' : 'buffered'}`, async () => {
      const groups = groupsByApi();
      assert.ok(groups.has(GEMINI) && groups.size > 1, [...groups.keys()].join());
      // The answer a function call would get, so a request that is sent fails on its response.
      const { sent, output } = harness(geminiCalls({ name: 'lookup', args: { city: 'Paris' } }));
      for (const [api, publicModelId] of groups) for (const [tools, refused] of [
        [[fn('lookup'), custom('lookup')], [1]],
        [[custom('lookup'), fn('lookup')], [1]],
        [[custom('lookup'), custom('lookup'), fn('other'), fn('lookup')], [1, 3]],
      ] as const) {
        await assert.rejects(output(publicModelId, tools, stream), (error) => {
          assert.ok(error instanceof FidelityError, `${api}: ${String(error)}`);
          assert.deepEqual(error.issues.map(({ path, feature }) => [path, feature]), refused.map((index) => [`$.tools[${index}].name`, 'tool name declared twice']), api);
          return true;
        });
      }
      assert.deepEqual(sent, []);
    });

    it(`reads a Gemini call by the tool it names when no custom tool shares the name, ${stream ? 'streamed' : 'buffered'}`, async () => {
      const { sent, output } = harness(geminiCalls({ name: 'lookup', args: { city: 'Paris' } }, { name: 'note', args: { input: 'Paris' } }));
      const publicModelId = groupsByApi().get(GEMINI)!;
      for (const tools of [[fn('lookup'), custom('note')], [fn('lookup'), fn('lookup'), custom('note')]]) {
        assert.deepEqual((await output(publicModelId, tools, stream)).map((item) => item.type === 'function_call' ? [item.type, item.name, item.arguments]
          : item.type === 'custom_tool_call' ? [item.type, item.name, item.input] : [item.type]), [
          ['function_call', 'lookup', '{"city":"Paris"}'], ['custom_tool_call', 'note', 'Paris'],
        ]);
      }
      assert.equal(sent.length, 2);
    });
  }
});
