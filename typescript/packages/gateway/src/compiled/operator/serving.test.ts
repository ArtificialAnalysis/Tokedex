import assert from 'node:assert/strict';
import type { LookupAddress } from 'node:dns';
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'vitest';
import {
  getAdapterRegistrySnapshot,
  getBehaviorContractRegistrySnapshot,
  getProjectionContractRegistrySnapshot,
  getRoutingStrategyRegistrySnapshot,
} from '@tokedex/provider-runtime-assets/compiled-authority';
const ADAPTER_REGISTRY_SNAPSHOT = getAdapterRegistrySnapshot();
const BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT = getBehaviorContractRegistrySnapshot();
const PROJECTION_CONTRACT_REGISTRY_SNAPSHOT = getProjectionContractRegistrySnapshot();
const ROUTING_STRATEGY_REGISTRY_SNAPSHOT = getRoutingStrategyRegistrySnapshot();
import { sealArtifact } from '@tokedex/provider-configuration/artifact-digests';

import { compiledOpenAiChatBinding } from '../standard-bindings.js';
import { narrowOperatorDeclarations } from './declarations.js';
import { createOperatorServing, type OperatorServingInput } from './serving.js';

const SNAPSHOTS = {
  adapterRegistry: ADAPTER_REGISTRY_SNAPSHOT,
  projectionContractRegistry: PROJECTION_CONTRACT_REGISTRY_SNAPSHOT,
  routingStrategyRegistry: ROUTING_STRATEGY_REGISTRY_SNAPSHOT,
  behaviorContractRegistry: BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT,
};
const POLICY = { allowPrivateNetworkOrigins: true };

interface Seen { readonly url: string | undefined; readonly headers: IncomingHttpHeaders; readonly body: Record<string, unknown> }

/** An OpenAI-compatible host; the nth buffered request gets the nth of `answers`, or the last. */
async function upstream(answers: readonly Record<string, unknown>[] = [{ content: 'Hello from the operator model' }]) {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
    request.on('end', () => {
      const body = JSON.parse(text) as Record<string, unknown>;
      seen.push({ url: request.url, headers: request.headers, body });
      const answer = answers[Math.min(seen.length, answers.length) - 1]!;
      const completion = {
        id: 'chatcmpl-operator', object: 'chat.completion', created: 1, model: String(body['model']),
        choices: [{ index: 0, finish_reason: answer['tool_calls'] === undefined ? 'stop' : 'tool_calls', message: { role: 'assistant', ...answer } }],
        usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 },
      };
      if (body['stream'] !== true) {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(completion));
        return;
      }
      response.setHeader('content-type', 'text/event-stream');
      const chunk = (delta: Record<string, unknown>, finish: string | null, usage?: unknown) => `data: ${JSON.stringify({ id: 'chatcmpl-operator', object: 'chat.completion.chunk', created: 1, model: body['model'], choices: [{ index: 0, delta, finish_reason: finish }], ...(usage === undefined ? {} : { usage }) })}\n\n`;
      response.end(`${chunk({ role: 'assistant', content: 'Hello' }, null)}${chunk({}, 'stop', completion.usage)}data: [DONE]\n\n`);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { seen, port: (server.address() as AddressInfo).port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const resolveToLoopback = (_hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => {
  callback(null, [{ address: '127.0.0.1', family: 4 }]);
};

function serving(declarations: unknown[], overrides: Partial<OperatorServingInput> = {}) {
  return createOperatorServing({
    models: narrowOperatorDeclarations(declarations.map((declaration) => ({ protocol: 'openai.chat-completions', ...declaration as Record<string, unknown> })), { policy: POLICY, reservedCredentialNames: new Set(['OPENAI_API_KEY']), custody: false }),
    reviewedAddresses: ['gpt-5.6-luna', 'claude-sonnet-5'],
    bindings: [compiledOpenAiChatBinding()],
    snapshots: SNAPSHOTS,
    credentials: { reserved: new Set(['OPENAI_API_KEY']), state: undefined, baseEnv: { AA_OPERATOR_KEY_VLLM: 'operator-secret', OPENAI_API_KEY: 'reviewed-secret' } },
    egress: { policy: POLICY, resolve: resolveToLoopback },
    ...overrides,
  });
}

const address = (publicModelId: string) => ({
  tenantId: 'operator', clientDialectId: 'openai.chat-completions', publicModelId,
});


test('an operator model refuses reasoning controls and never reaches its upstream for them', async () => {
  const host = await upstream();
  const operator = serving([{ publicModelId: 'my-qwen', baseUrl: `http://vllm.test:${host.port}`, upstreamModelId: 'qwen' }]);
  try {
    await assert.rejects(operator.engine!.respond(address('my-qwen'), { model: 'my-qwen', input: 'Hi', reasoning: { summary: 'detailed' } }, { ownerKey: 'owner' }));
    assert.equal(host.seen.length, 0);
    await operator.engine!.respond(address('my-qwen'), { model: 'my-qwen', input: 'Hi' }, { ownerKey: 'owner' });
    assert.equal(host.seen.length, 1);
    assert.equal(host.seen[0]!.headers.authorization, undefined, 'a model without a credential sends no Authorization header');
    assert.ok(!Object.hasOwn(host.seen[0]!.body, 'reasoning_effort'), 'the server chooses its own reasoning default');
  } finally {
    await operator.close();
    await host.close();
  }
});

test('an operator model is served only under the operator tenant and only on Chat', async () => {
  const host = await upstream();
  const operator = serving([{ publicModelId: 'my-qwen', baseUrl: `http://vllm.test:${host.port}`, upstreamModelId: 'qwen' }]);
  try {
    for (const wrong of [
      { ...address('my-qwen'), tenantId: 'production' },
      { ...address('my-qwen'), clientDialectId: 'anthropic.messages' },
      { ...address('my-qwen'), clientDialectId: 'openai.responses' },
    ]) {
      assert.throws(() => operator.engine!.resolve(wrong), JSON.stringify(wrong));
    }
    assert.equal(host.seen.length, 0);
  } finally {
    await operator.close();
    await host.close();
  }
});

test('a collision with reviewed serving disables only that operator model, and a compile failure disables the operator tier only', async () => {
  const colliding = serving([
    { publicModelId: 'GPT-5.6-Luna', baseUrl: 'https://models.example.com', upstreamModelId: 'x' },
    { publicModelId: 'my-qwen', baseUrl: 'https://models.example.com', upstreamModelId: 'qwen' },
  ]);
  try {
    assert.deepEqual(colliding.models.map((model) => [model.publicModelId, model.status, model.problem?.code]), [
      ['GPT-5.6-Luna', 'disabled', 'reviewed_address_collision'],
      ['my-qwen', 'serving', undefined],
    ]);
    assert.ok(colliding.engine !== undefined);
    assert.throws(() => colliding.engine!.resolve(address('GPT-5.6-Luna')));
  } finally {
    await colliding.close();
  }
  const broken = serving([{ publicModelId: 'my-qwen', baseUrl: 'https://models.example.com', upstreamModelId: 'qwen' }], {
    bindings: [{ ...compiledOpenAiChatBinding(), trustedProjectionImplementationVersion: '0.0.0' }],
  });
  assert.equal(broken.engine, undefined);
  assert.deepEqual(broken.models, [{ publicModelId: 'my-qwen', status: 'disabled', problem: { code: 'operator_compile_failed', message: 'the operator models could not be compiled; reviewed serving is unaffected' } }]);
});

test('operator serving disables the operator tier, without throwing, when handed any honestly resealed foreign registry', async () => {
  const declaration = { publicModelId: 'my-qwen', baseUrl: 'https://models.example.com', upstreamModelId: 'qwen' };
  const control = serving([declaration]);
  try {
    assert.deepEqual(control.models, [{ publicModelId: 'my-qwen', status: 'serving' }]);
  } finally {
    await control.close();
  }
  const reseal = <Snapshot extends { revision: string; contentDigest: string }>(domain: Parameters<typeof sealArtifact>[0], installed: Snapshot, edit: (body: any) => void) => {
    const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(installed) as any;
    edit(body);
    return sealArtifact(domain, body) as unknown as Snapshot;
  };
  const foreign = {
    adapterRegistry: reseal('adapter-registry-snapshot.v1', ADAPTER_REGISTRY_SNAPSHOT, (body) => {
      body.manifests = body.manifests.filter((manifest: { adapterId: string }) => manifest.adapterId !== 'xai.chat-completions');
    }),
    projectionContractRegistry: reseal('projection-contract-registry-snapshot.v1', PROJECTION_CONTRACT_REGISTRY_SNAPSHOT, (body) => {
      body.contracts = body.contracts.filter((contract: { projectionContractId: string }) => contract.projectionContractId !== 'gateway.anthropic-messages.v4');
    }),
    routingStrategyRegistry: reseal('routing-strategy-registry-snapshot.v1', ROUTING_STRATEGY_REGISTRY_SNAPSHOT, (body) => { body.strategies[1].maximumNativeAttempts += 1; }),
    behaviorContractRegistry: reseal('behavior-contract-registry-snapshot.v1', BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT, (body) => {
      const extra = { ...body.behaviorContracts[0], behaviorContractId: `${body.behaviorContracts[0].behaviorContractId}.unreferenced` };
      body.behaviorContracts = [...body.behaviorContracts, extra].sort((left: { behaviorContractId: string }, right: { behaviorContractId: string }) => (left.behaviorContractId < right.behaviorContractId ? -1 : 1));
    }),
  };
  for (const [name, snapshot] of Object.entries(foreign)) {
    const operator = serving([declaration], { snapshots: { ...SNAPSHOTS, [name]: snapshot } });
    assert.equal(operator.engine, undefined, name);
    assert.deepEqual(operator.models, [{ publicModelId: 'my-qwen', status: 'disabled', problem: { code: 'operator_compile_failed', message: 'the operator models could not be compiled; reviewed serving is unaffected' } }], name);
  }
});


test('the operator engine resolves only operator credentials, never a reviewed or arbitrary name', async () => {
  const host = await upstream();
  const operator = serving([{ publicModelId: 'my-qwen', baseUrl: `http://vllm.test:${host.port}`, upstreamModelId: 'qwen', credential: { environment: 'AA_OPERATOR_KEY_MISSING' } }]);
  try {
    await assert.rejects(operator.engine!.respond(address('my-qwen'), { model: 'my-qwen', input: 'Hi' }, { ownerKey: 'owner' }));
    assert.equal(host.seen.length, 0, 'an unset operator key is never replaced by another credential');
  } finally {
    await operator.close();
    await host.close();
  }
});



test('a missing native binding disables only its own declaration and the valid peer still dispatches', async () => {
  const host = await upstream();
  const operator = serving([
    { publicModelId: 'native-peer', baseUrl: `http://vllm.test:${host.port}`, upstreamModelId: 'invented-peer' },
    { publicModelId: 'missing-binding', baseUrl: `http://vllm.test:${host.port}`, upstreamModelId: 'invented-responses', protocol: 'openai.responses' },
  ]);
  try {
    assert.deepEqual(operator.models.map(({ publicModelId, status, problem }) => [publicModelId, status, problem?.code]), [
      ['native-peer', 'serving', undefined], ['missing-binding', 'disabled', 'operator_compile_failed'],
    ]);
    await operator.engine!.respond(address('native-peer'), { model: 'native-peer', input: 'hello' }, { ownerKey: 'fixture' });
    assert.equal(host.seen.length, 1);
    assert.equal(host.seen[0]!.body['model'], 'invented-peer');
  } finally {
    await operator.close();
    await host.close();
  }
});
