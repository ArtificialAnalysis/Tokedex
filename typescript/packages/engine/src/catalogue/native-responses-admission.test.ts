import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { testStaticAuthentication } from './compiled-authentication.fixtures.js';
import { describe, it } from 'vitest';

import { FidelityError, createInvocationSecretRegistry, createInMemoryContinuationLeaseStore, type CanonicalResponse, type FidelityDecision } from '@tokedex/core/ir';
import { decodeCanonicalResponsesRequest, encodeCanonicalResponsesResponse } from '@tokedex/codecs/responses';
import { testCatalogueModelMetadata, testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { CompiledGroupEngine, CompiledGroupError } from './compiled-groups.js';
import { compiledGroupPublicMessage, compiledRequestRefusalMessage } from './compiled-public-reasons.js';
import { testArtifact, testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { modelGroupTraits, selectGroup, selectGroups, selectModelGroup, traits, type GroupView } from '../../../provider-configuration/src/catalogue-traits.fixtures.js';
import { reviewedValidator } from './compiled-validator.fixtures.js';

function refused(message: string, publicReason?: CompiledGroupError['publicReason']) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof CompiledGroupError);
    assert.equal(error.kind, 'UnsupportedRequest');
    assert.ok(error.message.includes(message), error.message);
    assert.equal(error.publicReason, publicReason);
    return true;
  };
}

function refusedToolControl(message: string, path: string, type: string) {
  return (error: unknown): boolean => {
    refused(message, 'unadmitted-tool-control')(error);
    assert.ok(error instanceof CompiledGroupError);
    assert.equal(compiledGroupPublicMessage(error), `${path} of type "${type}" is not supported by this model; omit it`);
    return true;
  };
}

const authority = testCatalogue();
const nativeResponses = traits.onProviderApi('openai-responses');
const has = (view: GroupView, capabilityId: string) => view.group.capabilities.includes(capabilityId);
const domainValues = (view: GroupView, parameterId: string): readonly string[] => {
  const binding = view.group.operation.effectiveBehaviorBindings.flatMap((entry) => entry.parameterBindings).find((entry) => entry.parameterId === parameterId);
  const domain = authority.compiled.parameterDomainDefinitions.find((entry) => entry.parameterDomainId === binding?.parameterDomainId)?.domain;
  return domain?.kind === 'enum' ? domain.values.map(String) : [];
};
const CACHE = 'conversation.explicit-cache-breakpoints';
// Every Group a Responses client can address, those served natively by OpenAI Responses, and of those each
// model's own Group (an alias such as aa/openai spans several Deployments under another public id).
const RESPONSES = selectGroups(authority, traits.onClientDialect('openai.responses'));
const NATIVE = RESPONSES.filter((view) => nativeResponses.test(view, authority));
const DIRECT = NATIVE.filter((view) => !view.group.publicModelId.startsWith('aa/'));
const CACHED = DIRECT.filter((view) => has(view, CACHE)).map((view) => view.group.publicModelId);
const UNCACHED_NATIVE = DIRECT.filter((view) => !has(view, CACHE)).map((view) => view.group.publicModelId);
const UNCACHED = RESPONSES.filter((view) => !has(view, CACHE)).map((view) => view.group.publicModelId);
const CODEX_TOOLS = ['tools.function-roundtrip', 'tools.custom-roundtrip', 'tools.web-search', 'tools.namespace', 'tools.tool-search'];
const CODEX_TOOL_MODELS = NATIVE.filter((view) => CODEX_TOOLS.every((capability) => has(view, capability))).map((view) => view.group.publicModelId);
// A native model that binds every hosted family; one that binds namespaces but not custom tools or tool search.
const FULL = DIRECT.find((view) => [CACHE, 'tools.code-interpreter', 'tools.image-generation', ...CODEX_TOOLS].every((capability) => has(view, capability)))!.group.publicModelId;
const NAMESPACE_ONLY = DIRECT.find((view) => has(view, 'tools.namespace') && !has(view, 'tools.custom-roundtrip') && !has(view, 'tools.tool-search'))!.group.publicModelId;
const CROSS_DIALECT = ['anthropic-messages', 'google-generate-content']
  .map((providerApiId) => selectGroup(authority, traits.onClientDialect('openai.responses'), traits.onProviderApi(providerApiId)).group.publicModelId);
// The quality and ordered ModelGroups with a native member, and the model that member serves.
const MODEL_GROUP_DEFAULTS = ['model-group.quality.v1', 'model-group.ordered.v1'].map((strategyId) => {
  const view = selectModelGroup(authority, modelGroupTraits.modelGroupStrategy(strategyId), modelGroupTraits.someCandidate(nativeResponses));
  const native = view.candidates.find((candidate) => candidate.group.clientDialectId === 'openai.responses' && nativeResponses.test(candidate, authority))!;
  return [view.modelGroup.publicModelId, native.deployments[0]!.upstreamModelId] as const;
});

function artifact(name: string): unknown {
  return testArtifact(name);
}

function scopedCacheKey(model: string, key: string): string {
  const hash = createHash('sha256');
  for (const part of ['prompt-cache-affinity.v1', 'openai', model, 'test-owner', key]) {
    const bytes = Buffer.alloc(4 + 2 * part.length);
    bytes.writeUInt32BE(part.length);
    for (let index = 0; index < part.length; index++) bytes.writeUInt16BE(part.charCodeAt(index), 4 + 2 * index);
    hash.update(bytes);
  }
  return hash.digest('hex');
}

function harness(seedOutput: readonly Record<string, unknown>[] = []) {
  const calls: Record<string, unknown>[] = [];
  let credentials = 0;
  let factories = 0;
  const registries = testCatalogueRegistries(authority);
  const adapters = registries.adapters;
  const engine = new CompiledGroupEngine(reviewedValidator.validate(artifact('compiled.v1.json')), {
    adapters: { adapterRegistryContentDigest: adapters.adapterRegistryContentDigest, get(id) {
      const adapter = adapters.get(id);
      return adapter === undefined ? undefined : { ...adapter, createProvider(input) { factories += 1; return adapter.createProvider(input); } };
    } },
    behaviors: registries.behaviors,
    projections: registries.projections,
    routingStrategies: registries.routingStrategies,
    modelGroupStrategies: registries.modelGroupStrategies,
    modelMetadata: testCatalogueModelMetadata(authority),
    validator: reviewedValidator,
  }, {
    authentication: testStaticAuthentication(() => () => { credentials += 1; return 'test-key'; }),
    continuationStore: createInMemoryContinuationLeaseStore(),
    fetchImpl: async (url, init) => {
      assert.equal(String(url), 'https://api.openai.com/v1/responses');
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push(body);
      const response = {
        id: `resp_${calls.length}`, object: 'response', created_at: 1, model: body['model'], status: 'completed',
        output: calls.length === 1 ? seedOutput : [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
      };
      if (body['stream'] !== true) return Response.json(response);
      return new Response([
        { type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress' } },
        { type: 'response.completed', sequence_number: 1, response },
      ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  const run = async (model: string, body: Record<string, unknown>, policy: 'strict' | 'best_effort' = 'strict') => {
    const secrets = createInvocationSecretRegistry(() => 'native-responses-test');
    try {
      const request = decodeCanonicalResponsesRequest({ model, input: 'Hi', store: false, ...body }, {
        request: { dialect: 'openai.responses', clientProfile: 'codex', endpoint: '/v1/responses', transport: body['stream'] === true ? 'sse' : 'json', fidelityPolicy: policy },
        sensitiveValues: secrets,
      }).value.request;
      const target = { tenantId: 'production', clientDialectId: 'openai.responses', publicModelId: model } as const;
      if (body['stream'] === true) {
        const events = [];
        let completed: CanonicalResponse | undefined;
        for await (const event of engine.stream(target, request, { ownerKey: 'test-owner' })) {
          events.push(event);
          if (event.event.type === 'response.completed') completed = event.event.response;
        }
        assert.ok(events.some((event) => event.event.type === 'response.completed'));
        assert.ok(completed);
        return encodeCanonicalResponsesResponse({ responses: [completed], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] }, {
          dialect: 'openai.responses', clientProfile: 'codex', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: policy,
        });
      }
      return encodeCanonicalResponsesResponse(await engine.respond(target, request, { ownerKey: 'test-owner' }), {
        dialect: 'openai.responses', clientProfile: 'codex', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: policy,
      });
    } finally { secrets.dispose(); }
  };
  return { run, calls, engine, credentials: () => credentials, factories: () => factories };
}

// Each native Responses model's admitted reasoning controls and tool posture, as its Group binds them.
const MODELS = DIRECT.map((view) => ({
  model: view.group.publicModelId,
  efforts: domainValues(view, 'reasoning.effort'),
  summaries: domainValues(view, 'reasoning.summary'),
  contexts: domainValues(view, 'reasoning.context'),
  custom: has(view, 'tools.custom-roundtrip'),
  hostedChoices: has(view, 'tools.hosted-tool-choice'),
}));
const CODEX_DEFAULT = MODELS.filter((model) => model.efforts.includes('medium') && model.summaries.includes('auto') && model.contexts.includes('all_turns') && model.custom).map((model) => model.model);
const GRAMMAR_TOOL = { type: 'custom', name: 'apply_patch', format: { type: 'grammar', syntax: 'lark', definition: 'start: "patch"' } };

describe('native Responses admission', () => {


  it('leaves native Responses encrypted output intact without a response-loss report', async () => {
    const h = harness([{ type: 'reasoning', id: 'rs_invented', encrypted_content: 'invented-opaque-state', summary: [] }]);
    const reports: FidelityDecision[] = [];
    const model = DIRECT[0]!.group.publicModelId;
    const served = await h.engine.respondProjected({ tenantId: authority.compiled.tenantId, clientDialectId: 'openai.responses', publicModelId: model }, {
      model, fidelity: 'strict', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hi' }] }],
    }, { ownerKey: 'test-owner', onResponseProjectionReport: (report) => reports.push(report) });
    assert.equal(served.publicResult, served.nativeResult);
    assert.match(JSON.stringify(served.publicResult), /invented-opaque-state/);
    assert.deepEqual(reports, []);
    const wire = await harness([{ type: 'reasoning', id: 'rs_invented', encrypted_content: 'invented-opaque-state', summary: [] }]).run(model, {});
    assert.match(JSON.stringify(wire), /"encrypted_content":"invented-opaque-state"/);
    assert.doesNotMatch(JSON.stringify(wire), /x-tokedex-fidelity-v1/);
  });


  it('refuses explicit and compact opaque messages before the real Responses adapter or fetch', async () => {
    const h = harness();
    const target = { tenantId: 'production', clientDialectId: 'openai.responses', publicModelId: FULL } as const;
    const context = { ownerKey: 'test-owner' };
    for (const discriminator of [{ type: 'message' }, {}]) for (const nativeType of ['message', 'reasoning'])
    for (const field of ['input', 'instructions'] as const) {
      const request = { model: FULL, input: 'Hi', [field]: [{
        type: 'opaque' as const, dialect: 'openai.responses' as const, nativeType,
        data: { ...discriminator, role: 'user', content: [{ type: 'input_image', image_url: 'https://example.invalid/pixel.png' }] },
      }] };
      const check = refused('opaque message', 'opaque-declaring-item');
      await assert.rejects(() => h.engine.respond(target, request, context), check);
      await assert.rejects(async () => { for await (const _event of h.engine.stream(target, request, context)) assert.fail('unexpected event'); }, check);
      await assert.rejects(() => h.engine.countTokens(target, request, context), check);
    }
    assert.equal(h.credentials(), 0);
    assert.equal(h.factories(), 0);
    assert.deepEqual(h.calls, []);
  });


  it('preserves the same explicit cache policy on every native Group that binds it', async () => {
    for (const model of CACHED) {
      const h = harness();
      for (const policy of ['strict', 'best_effort'] as const) {
        for (const count of [1, 4]) {
          const marked = { type: 'input_text', text: 'cached', prompt_cache_breakpoint: { mode: 'explicit' } };
          const input = [
            { type: 'message', role: 'user', content: [...Array.from({ length: count - 1 }, () => marked), { type: 'input_text', text: 'hello' }] },
            { type: 'function_call', call_id: 'cache_call', name: 'shell', arguments: '{}' },
            { type: 'function_call_output', call_id: 'cache_call', output: [marked] },
          ];
          const body = { input, prompt_cache_options: { mode: 'explicit', ttl: '30m' } };
          await h.run(model, body, policy);
          assert.deepEqual(h.calls.at(-1)?.['input'], input);
          assert.deepEqual(h.calls.at(-1)?.['prompt_cache_options'], body.prompt_cache_options);
        }
      }
      assert.equal(h.calls.length, 4);
    }
  });

  it('preserves image and developer/system markers in JSON and streaming dispatch', async () => {
    const marker = { mode: 'explicit' };
    const input = [
      { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'system', prompt_cache_breakpoint: marker }] },
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'developer', prompt_cache_breakpoint: marker }] },
      { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://image.test/cache.png', prompt_cache_breakpoint: marker }] },
    ];
    for (const model of CACHED) {
      const h = harness();
      for (const policy of ['strict', 'best_effort'] as const) {
        for (const stream of [false, true]) {
          await h.run(model, { input, stream, prompt_cache_options: { mode: 'explicit', ttl: '30m' } }, policy);
          assert.deepEqual(h.calls.at(-1)?.['input'], input);
        }
      }
      assert.equal(h.calls.length, 4);
    }
  });

  it('refuses assistant output markers and five image markers before credentials or dispatch', async () => {
    const marker = { mode: 'explicit' };
    const inputs = [
      [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'unhonoured', prompt_cache_breakpoint: marker }] }],
      [{ type: 'message', role: 'user', content: Array.from({ length: 5 }, () => ({ type: 'input_image', image_url: 'https://image.test/cache.png', prompt_cache_breakpoint: marker })) }],
    ];
    for (const model of CACHED) {
      const h = harness();
      for (const policy of ['strict', 'best_effort'] as const) {
        for (const input of inputs) {
          await assert.rejects(h.run(model, { input, prompt_cache_options: { mode: 'explicit', ttl: '30m' } }, policy), FidelityError);
        }
      }
      assert.equal(h.calls.length, 0);
      assert.equal(h.credentials(), 0);
    }
  });

  it('refuses image cache markers on every Responses Group that does not bind them, before credentials or dispatch', async () => {
    const input = [{ type: 'message', role: 'user', content: [{
      type: 'input_image', image_url: 'https://image.test/cache.png', prompt_cache_breakpoint: { mode: 'explicit' },
    }] }];
    for (const model of UNCACHED) {
      const h = harness();
      for (const policy of ['strict', 'best_effort'] as const) {
        for (const stream of [false, true]) {
          for (const controls of [{}, { prompt_cache_options: { mode: 'explicit', ttl: '30m' } }]) {
            await assert.rejects(h.run(model, { input, stream, ...controls }, policy), refused('does not admit requested behavior conversation.explicit-cache-breakpoints', 'capability-unadmitted'));
          }
        }
      }
      assert.equal(h.calls.length, 0, model);
      assert.equal(h.credentials(), 0, model);
    }
  });

  it('refuses cache markers and options on native Groups that do not bind them, before credentials', async () => {
    const markedInput = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'cached', prompt_cache_breakpoint: { mode: 'explicit' } }] }];
    const options = { mode: 'explicit', ttl: '30m' };
    for (const model of UNCACHED_NATIVE) {
      const h = harness();
      for (const policy of ['strict', 'best_effort'] as const) {
        for (const body of [{ input: markedInput }, { prompt_cache_options: options }, { input: markedInput, prompt_cache_options: options }]) {
          await assert.rejects(h.run(model, body, policy), refused('does not admit requested behavior conversation.explicit-cache-breakpoints', 'capability-unadmitted'));
        }
      }
      assert.equal(h.calls.length, 0);
      assert.equal(h.credentials(), 0);
    }
  });

  it('serves the Codex default through the native members of quality and fast ModelGroups', async () => {
    const h = harness();
    const body = {
      stream: true, reasoning: { effort: 'medium', summary: 'auto', context: 'all_turns' },
      tools: [{ type: 'function', name: 'shell', parameters: { type: 'object' } }, GRAMMAR_TOOL],
      text: { verbosity: 'medium' }, prompt_cache_key: 'test-cache', parallel_tool_calls: false,
    };
    for (const policy of ['strict', 'best_effort'] as const) {
      for (const [model, nativeModel] of MODEL_GROUP_DEFAULTS) {
        await h.run(model!, body, policy);
        assert.equal(h.calls.at(-1)?.['model'], nativeModel);
        for (const [key, value] of Object.entries(body)) assert.deepEqual(h.calls.at(-1)?.[key], key === 'prompt_cache_key' ? scopedCacheKey(nativeModel, String(value)) : value);
      }
    }
    assert.equal(h.calls.length, 4);
  });

  for (const model of MODELS) {
    it(`${model.model} preserves every admitted reasoning control, including context-only`, async () => {
      const h = harness();
      for (const [parameter, values] of [['effort', model.efforts], ['summary', model.summaries], ['context', model.contexts]] as const) {
        for (const value of values) {
          const reasoning = { [parameter]: value };
          await h.run(model.model, { reasoning });
          assert.deepEqual(h.calls.at(-1)?.['reasoning'], reasoning);
        }
      }
    });

    it(`${model.model} rejects unsupported controls before credential release in both policies`, async () => {
      const h = harness();
      for (const policy of ['strict', 'best_effort'] as const) {
        for (const value of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].filter((value) => !model.efforts.includes(value))) {
          await assert.rejects(h.run(model.model, { reasoning: { effort: value } }, policy), refused('rejects behavior parameter reasoning.effort', 'reasoning-effort-value-unadmitted'));
        }
        for (const value of ['auto', 'concise', 'detailed', 'none'].filter((value) => !model.summaries.includes(value))) {
          await assert.rejects(h.run(model.model, { reasoning: { summary: value } }, policy), value === 'none'
            ? { name: 'CanonicalValidationError', message: /^\$\.reasoning\.summary: Invalid option: expected one of /u }
            : refused('rejects behavior parameter reasoning.summary', 'reasoning-summary-value-unadmitted'));
        }
        for (const value of ['auto', 'current_turn', 'all_turns'].filter((value) => !model.contexts.includes(value))) {
          await assert.rejects(h.run(model.model, { reasoning: { context: value } }, policy), refused('rejects behavior parameter reasoning.context'));
        }
      }
      assert.equal(h.calls.length, 0);
      assert.equal(h.credentials(), 0);
    });

    it(`${model.model} preserves the four bound hosted declarations and ${model.hostedChoices ? 'every' : 'only the auto'} choice offline`, async () => {
      const h = harness();
      for (const tool of [
        { type: 'web_search' },
        { type: 'web_search_preview' },
        { type: 'code_interpreter', container: { type: 'auto' } },
        { type: 'image_generation' },
      ]) {
        for (const choice of [undefined, 'auto']) {
          await h.run(model.model, { tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }, tool], ...(choice === undefined ? {} : { tool_choice: choice }) });
          assert.deepEqual(h.calls.at(-1)?.['tools'], [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }, tool]);
        }
        for (const choice of [{ type: tool.type }, { type: 'allowed_tools', mode: 'required', tools: [{ type: tool.type }] }, 'required', 'none', { type: 'function', name: 'lookup' }]) {
          const body = { tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }, tool], tool_choice: choice };
          if (model.hostedChoices) {
            await h.run(model.model, body);
            assert.deepEqual(h.calls.at(-1)?.['tool_choice'], choice);
          } else {
            await assert.rejects(h.run(model.model, body), (error: unknown) => {
              refused('does not admit requested behavior tools.hosted-tool-choice', 'hosted-tool-choice-auto-only')(error);
              assert.equal(compiledGroupPublicMessage(error as CompiledGroupError), `tools[1] of type "${tool.type}" is served by this model only with tool_choice "auto"; send "auto" or omit tool_choice`);
              return true;
            });
          }
        }
      }
      assert.equal(h.calls.length, 4 * (model.hostedChoices ? 7 : 2));
    });

    it(`${model.model} ${model.custom ? 'preserves' : 'refuses'} plain and grammar custom tools`, async () => {
      const h = harness();
      for (const tool of [{ type: 'custom', name: 'exec' }, GRAMMAR_TOOL]) {
        if (model.custom) {
          await h.run(model.model, { tools: [tool] });
          assert.deepEqual(h.calls.at(-1)?.['tools'], [tool]);
        } else await assert.rejects(h.run(model.model, { tools: [tool] }), refused('does not admit requested behavior tools.custom-roundtrip', 'unadmitted-tool'));
      }
      if (!model.custom) { assert.equal(h.calls.length, 0); assert.equal(h.credentials(), 0); }
    });
  }

  for (const model of CODEX_DEFAULT) {
    it(`${model} dispatches the streamed Codex default with exact controls and grammar`, async () => {
      const h = harness();
      const body = {
        stream: true, reasoning: { effort: 'medium', summary: 'auto', context: 'all_turns' },
        tools: [{ type: 'function', name: 'shell', parameters: { type: 'object' } }, GRAMMAR_TOOL],
        text: { verbosity: 'medium' }, prompt_cache_key: 'test-cache', parallel_tool_calls: false,
      };
      await h.run(model, body);
      for (const [key, value] of Object.entries(body)) assert.deepEqual(h.calls[0]?.[key], key === 'prompt_cache_key' ? scopedCacheKey(String(h.calls[0]?.['model']), String(value)) : value);
      assert.equal(h.calls[0]?.['store'], false);
      assert.equal(h.calls[0]?.['model'], selectGroup(authority, traits.publicAddress(model), traits.onClientDialect('openai.responses')).deployments[0]!.upstreamModelId);
    });
  }

  it('preserves code-mode additional tools, namespaced calls and grammar results', async () => {
    const h = harness();
    const tool = { type: 'namespace', name: 'functions', description: 'Execute code', tools: [{ type: 'custom', name: 'exec' }] };
    const input = [
      { type: 'message', role: 'user', content: 'Run code' },
      { type: 'additional_tools', id: 'extra_1', role: 'developer', tools: [tool] },
      { type: 'custom_tool_call', id: 'call_item_1', call_id: 'call_1', namespace: 'functions', name: 'exec', input: 'text(1)' },
      { type: 'custom_tool_call_output', call_id: 'call_1', output: '1' },
    ];
    for (const model of MODELS.filter((model) => model.custom)) {
      await h.run(model.model, { tools: [tool], input });
      assert.deepEqual(h.calls.at(-1)?.['tools'], [tool]);
      assert.deepEqual(h.calls.at(-1)?.['input'], input);
    }
  });

  it('replays native web-search history with and without a current tool on every Responses model', async () => {
    const input = [{ type: 'web_search_call', id: 'search_1', status: 'completed', action: { type: 'search', query: 'test' } }];
    for (const model of MODELS) {
      const h = harness();
      for (const tools of [undefined, [{ type: 'web_search' }], [{ type: 'web_search_preview' }]]) {
        await h.run(model.model, { input, ...(tools === undefined ? {} : { tools }) });
        assert.deepEqual(h.calls.at(-1)?.['input'], input);
      }
    }
  });

  it('serves two-turn stateless code-interpreter replay with and without a current declaration', async () => {
    const call = { type: 'code_interpreter_call', id: 'ci_fixture', status: 'completed', container_id: 'container_fixture', code: 'print(2 + 2)', outputs: [{ type: 'logs', logs: '4\n' }] };
    const message = { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '4', annotations: [] }] };
    for (const policy of ['strict', 'best_effort'] as const) for (const stream of [false, true]) for (const declared of [false, true]) {
      const h = harness([call, message]);
      const initial = [{ type: 'message', role: 'user', content: 'Use Python to calculate 2 + 2.' }];
      const tool = { type: 'code_interpreter', container: { type: 'auto' } };
      const first = await h.run(FULL, { input: initial, tools: [tool], tool_choice: 'required', include: ['code_interpreter_call.outputs'], stream }, policy);
      assert.deepEqual(first.output, [call, message]);
      const input = [...initial, ...first.output as readonly unknown[], { type: 'message', role: 'user', content: 'Reply OK without tools.' }];
      await h.run(FULL, { input, stream, tool_choice: 'none', ...(declared ? { tools: [tool] } : {}) }, policy);
      assert.equal(h.calls.length, 2);
      assert.equal(h.factories(), 2);
      assert.ok(h.calls.every((body) => body.store === false));
      assert.deepEqual(h.calls[1]?.input, input);
    }
  });

  it('refuses every image-call input shape with the same public explanation before dispatch', async () => {
    const shaped = { type: 'image_generation_call', id: 'ig_fixture', status: 'completed', result: 'fixture-image' };
    const raw = { ...shaped, action: 'generate', background: 'opaque', output_format: 'jpeg', quality: 'low', revised_prompt: 'black square', size: '1024x1024' };
    const h = harness();
    for (const item of [raw, shaped, { type: 'image_generation_call' }, { ...raw, status: 'unexpected' }]) {
      for (const policy of ['strict', 'best_effort'] as const) for (const stream of [false, true]) {
        await assert.rejects(h.run(FULL, { input: [{ role: 'user', content: 'hello' }, item], stream }, policy), (error: unknown) => {
          assert.ok(error instanceof FidelityError);
          assert.equal(error.phase, 'request');
          assert.deepEqual(error.issues.map((issue) => issue.path), ['$.input[1]']);
          const message = compiledRequestRefusalMessage(error);
          assert.match(message, /router does not accept a replayed image_generation_call/);
          assert.match(message, /provider does not keep image_generation_call items when store is false, so they cannot be replayed/);
          assert.doesNotMatch(message, /previous_response_id/);
          assert.match(message, /send the image back as an input_image instead/);
          assert.match(message, /drop the item/);
          return true;
        });
      }
    }
    for (const item of [
      { type: 'image_generation_call', id: 'ig_fixture', assistantMessageId: 'msg_fixture', status: 'completed', result: 'fixture-image' },
      { type: 'opaque', id: 'ig_fixture', dialect: 'openai.responses', nativeType: 'image_generation_call', data: raw },
    ] as const) {
      for (const field of ['input', 'instructions'] as const) for (const fidelity of ['strict', 'best_effort'] as const) for (const stream of [false, true]) {
        const address = { tenantId: 'production', clientDialectId: 'openai.responses', publicModelId: FULL } as const;
        const request = { model: FULL, input: 'hello', [field]: [item], fidelity, stream };
        await assert.rejects(async () => {
          if (stream) { for await (const event of h.engine.stream(address, request, { ownerKey: 'test-owner' })) assert.fail(`unexpected event ${event.event.type}`); }
          else await h.engine.respond(address, request, { ownerKey: 'test-owner' });
        }, (error: unknown) => {
          assert.ok(error instanceof FidelityError);
          assert.equal(error.phase, 'request');
          assert.deepEqual(error.issues.map((issue) => ({ code: issue.code, path: issue.path })), [{ code: 'image-generation-replay-unsupported', path: `$.${field}[0]` }]);
          assert.equal(compiledRequestRefusalMessage(error), `request cannot be represented by this deployment without losing required state: $.${field}[0]; the router does not accept a replayed image_generation_call: the provider does not keep image_generation_call items when store is false, so they cannot be replayed; send the image back as an input_image instead, or drop the item`);
          return true;
        });
      }
    }
    assert.equal(h.calls.length, 0);
    assert.equal(h.credentials(), 0);
    assert.equal(h.factories(), 0);
  });

  it('serves the Codex default tool set on every Group that binds it and names the first unbound tool on a namespace-only model', async () => {
    const namespace = { type: 'namespace', name: 'multi_agent_v1', description: 'Agents', tools: [{ type: 'function', name: 'close_agent', parameters: { type: 'object' } }] };
    const toolSearch = { type: 'tool_search', execution: 'client', description: 'Find tools', parameters: { type: 'object', properties: { query: { type: 'string' } } } };
    const tools = [{ type: 'function', name: 'shell', parameters: { type: 'object' } }, GRAMMAR_TOOL, { type: 'web_search', external_web_access: false }, namespace, toolSearch];
    const h = harness();
    for (const model of CODEX_TOOL_MODELS) {
      await h.run(model, { tools, tool_choice: 'auto', stream: true });
      assert.deepEqual(h.calls.at(-1)?.['tools'], tools, model);
    }
    await assert.rejects(h.run(NAMESPACE_ONLY, { tools, tool_choice: 'auto' }), (error: unknown) => {
      refused('does not admit requested behavior tools.tool-search', 'unadmitted-tool')(error);
      assert.equal(compiledGroupPublicMessage(error as CompiledGroupError), 'tools[4] of type "tool_search" is not supported by this model');
      return true;
    });
    await assert.rejects(h.run(NAMESPACE_ONLY, { tools: tools.filter((tool) => tool !== toolSearch), tool_choice: 'auto' }), refused('does not admit requested behavior tools.custom-roundtrip', 'unadmitted-tool'));
    assert.equal(h.calls.length, CODEX_TOOL_MODELS.length);
  });

  it('serves a two-turn namespaced function round trip on a namespace-only model and refuses a namespaced custom tool by name', async () => {
    const namespace = { type: 'namespace', name: 'multi_agent_v1', description: 'Agents', tools: [{ type: 'function', name: 'close_agent', parameters: { type: 'object' } }] };
    const call = { type: 'function_call', id: 'fc_fixture', status: 'completed', call_id: 'call_1', name: 'close_agent', namespace: 'multi_agent_v1', arguments: '{"target":"agent-1"}' };
    const h = harness([call]);
    const initial = [{ type: 'message', role: 'user', content: 'Close agent-1.' }];
    const first = await h.run(NAMESPACE_ONLY, { input: initial, tools: [namespace], tool_choice: 'auto' });
    assert.deepEqual(first.output, [call]);
    const { status: _status, ...replayed } = call;
    const input = [...initial, replayed, { type: 'function_call_output', call_id: 'call_1', output: 'closed' }];
    await h.run(NAMESPACE_ONLY, { input, tools: [namespace], tool_choice: 'auto' });
    assert.deepEqual(h.calls[1]?.['input'], input);
    // A namespace member is admitted like a top-level tool of its type, so the model's missing custom binding names it.
    await assert.rejects(h.run(NAMESPACE_ONLY, { tools: [{ type: 'function', name: 'shell', parameters: { type: 'object' } }, { ...namespace, tools: [{ type: 'custom', name: 'exec' }] }] }), (error: unknown) => {
      refused('does not admit requested behavior tools.custom-roundtrip', 'unadmitted-tool-control')(error);
      assert.equal(compiledGroupPublicMessage(error as CompiledGroupError), 'tools[1].tools[0] of type "custom" is not supported by this model; omit it');
      return true;
    });
    const twoDeep = { ...namespace, tools: [{ type: 'namespace', name: 'inner', description: 'Inner', tools: [{ type: 'custom', name: 'exec' }] }] };
    await assert.rejects(h.run(NAMESPACE_ONLY, { tools: [{ type: 'function', name: 'shell', parameters: { type: 'object' } }, twoDeep] }), (error: unknown) => {
      refused('nests a tool that only the top level can declare', 'unnestable-tool')(error);
      assert.equal(compiledGroupPublicMessage(error as CompiledGroupError), 'tools[1].tools[0] of type "namespace" cannot be nested in a namespace; only function and custom tools can, so declare it at the top level');
      return true;
    });
    assert.equal(h.calls.length, 2);
  });

  it('refuses by path any tool other than a function or custom tool nested in a namespace, before dispatch', async () => {
    const h = harness();
    const fn = { type: 'function', name: 'close_agent', parameters: { type: 'object' } };
    const nestedTools = [
      { type: 'tool_search' },
      { type: 'file_search', vector_store_ids: ['test-store'] },
      { type: 'web_search' },
      { type: 'namespace', name: 'inner', description: 'Inner', tools: [fn] },
    ];
    for (const model of [FULL, NAMESPACE_ONLY]) {
      for (const nested of nestedTools) {
        for (const toolChoice of ['auto', 'required']) {
          const tools = [fn, { type: 'namespace', name: 'agents', description: 'Agents', tools: [fn, nested] }];
          await assert.rejects(h.run(model, { tools, tool_choice: toolChoice }), (error: unknown) => {
            refused('nests a tool that only the top level can declare', 'unnestable-tool')(error);
            assert.equal(compiledGroupPublicMessage(error as CompiledGroupError), `tools[1].tools[1] of type "${nested.type}" cannot be nested in a namespace; only function and custom tools can, so declare it at the top level`);
            return true;
          });
        }
      }
    }
    const searched = { type: 'tool_search_output', execution: 'client', call_id: 'call_search', status: 'completed', tools: [{ type: 'namespace', name: 'agents', description: 'Agents', tools: [{ type: 'web_search' }] }] };
    const input = [{ type: 'message', role: 'user', content: 'Search.' }, { type: 'tool_search_call', execution: 'client', call_id: 'call_search', status: 'completed', arguments: {} }, searched];
    await assert.rejects(h.run(FULL, { tools: [{ type: 'tool_search', execution: 'client', description: 'Find tools', parameters: { type: 'object' } }], input }), (error: unknown) => {
      refused('nests a tool that only the top level can declare', 'unnestable-tool')(error);
      assert.equal(compiledGroupPublicMessage(error as CompiledGroupError), '$.input[2].tools[0].tools[0] of type "web_search" cannot be nested in a namespace; only function and custom tools can, so declare it at the top level');
      return true;
    });
    assert.equal(h.calls.length, 0);
  });

  it('retains pass-through verbosity and refuses unbound native tool families', async () => {
    const h = harness();
    for (const model of MODELS) {
      for (const verbosity of ['low', 'medium', 'high']) {
        await h.run(model.model, { text: { verbosity } });
        assert.deepEqual(h.calls.at(-1)?.['text'], { verbosity });
      }
    }
    const before = h.calls.length;
    await assert.rejects(h.run(FULL, { tools: [{ type: 'file_search', vector_store_ids: ['test-store'] }] }), refused('Group request has an unadmitted tool family', 'unadmitted-tool'));
    const search = { type: 'tool_search_call', execution: 'client', call_id: 'call_search', status: 'completed', arguments: {} };
    const searched = { type: 'tool_search_output', execution: 'client', call_id: 'call_search', status: 'completed', tools: [{ type: 'file_search', vector_store_ids: ['test-store'] }] };
    await assert.rejects(h.run(FULL, { input: [{ type: 'message', role: 'user', content: 'Search.' }, search, searched] }), (error: unknown) => {
      refused('Group request has an unadmitted tool family', 'unadmitted-tool-control')(error);
      assert.equal(compiledGroupPublicMessage(error as CompiledGroupError), '$.input[2].tools[0] of type "file_search" is not supported by this model; omit it');
      return true;
    });
    assert.equal(h.calls.length, before);
  });

  it('names cross-dialect hosted choices and input histories in pre-dispatch refusals', async () => {
    const h = harness();
    for (const model of CROSS_DIALECT) {
      const address = { tenantId: 'production', clientDialectId: 'openai.responses', publicModelId: model } as const;
      for (const policy of ['strict', 'best_effort'] as const) {
        await assert.rejects(h.run(model, { tools: [{ type: 'code_interpreter', container: { type: 'auto' } }] }, policy), refused('Group request has an unadmitted tool family', 'unadmitted-tool'));
        await assert.rejects(h.run(model, { input: [{ type: 'web_search_call', id: 'search_1', status: 'completed', action: { type: 'search', query: 'test' } }] }, policy), refusedToolControl('Group request has an unadmitted input-contained tool family', '$.input[0]', 'web_search_call'));
        await assert.rejects(h.run(model, { input: [{ role: 'user', content: 'hello' }, { type: 'code_interpreter_call', id: 'ci_fixture', status: 'completed', container_id: 'container_fixture', code: 'print(4)', outputs: [] }] }, policy), refusedToolControl('Group request has an unadmitted input-contained tool family', '$.input[1]', 'code_interpreter_call'));
        for (const type of ['code_interpreter', 'image_generation', 'web_search', 'web_search_preview'] as const) {
          for (const choice of [{ type }, { type: 'allowed_tools', mode: 'required', tools: [{ type: 'function', name: 'lookup' }, { type }] }] as const) {
            const path = choice.type === 'allowed_tools' ? '$.tool_choice.tools[1]' : '$.tool_choice';
            await assert.rejects(h.engine.respond(address, { model, input: 'hello', toolChoice: choice, fidelity: policy }, { ownerKey: 'test-owner' }), refusedToolControl('Group request has an unadmitted tool choice family', path, type));
          }
        }
      }
    }
    assert.equal(h.calls.length, 0); assert.equal(h.credentials(), 0);
    assert.equal(h.factories(), 0);
  });
});
