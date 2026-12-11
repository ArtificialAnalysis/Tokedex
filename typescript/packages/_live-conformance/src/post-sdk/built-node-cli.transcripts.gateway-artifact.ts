// The built Node CLI's selected single cells and multi-turn transcripts: the
// sealed OpenAI SDK stream, tool roundtrips, signed Google history, custom
// grammars and continuation isolation. The other built Node CLI cases are in the sibling
// built-node-cli.*.gateway-artifact.ts files.
import { NATIVE_RESPONSES_DEFAULT_GATEWAY_CELL, NATIVE_RESPONSES_DEFAULT_BEHAVIORS, NATIVE_RESPONSES_DEFAULT_PARAMETERS, createNamespacedCustomToolGatewayFixture, EXPLICIT_CACHE_BEHAVIOR, EXPLICIT_CACHE_PARAMETERS, ALL_TURNS_REASONING_BEHAVIOR, ALL_TURNS_REASONING_PARAMETERS, NAMESPACED_CUSTOM_TOOL_BEHAVIORS } from './namespaced-custom-tool-gateway-fixture.js';
import { createCustomToolGatewayFixture, CUSTOM_TOOL_BEHAVIORS } from './custom-tool-gateway-fixture.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { onTestFinished, test } from 'vitest';
import {
  PUBLIC_TEXT_STREAM_REPRESENTATIVES_V2,
  builtCliGateway,
  nativeFixtureCell,
  publicFixtureCell,
  registerSharedBuiltCli,
  runtimeBinding,
  startSharedBuiltCli,
} from './built-node-cli-artifact.js';
import { POST_SDK_OFFLINE_GATEWAY_CELLS_V2 } from './cohort-v2.js';
import { createExternalGatewayExecutorPortsV2 } from './external-gateway-executor-v2.js';
import {
  CHAT_TO_ANTHROPIC_TOOL_CELL_V2,
  CHAT_TO_GOOGLE_TOOL_CELL_V2,
  MESSAGES_TO_GOOGLE_TOOL_CELL_V2,
  RESPONSES_TO_ANTHROPIC_TOOL_CELL_V2,
  assertChatToolPublicTurnV2,
  assertChatToolNativeHistoryV2,
  crossGoogleToolNativeFetchV2,
  assertCrossGoogleToolPublicTurnV2,
  assertResponsesToolNativeHistoryV2,
  chatToAnthropicToolFirstRequestV2,
  chatToAnthropicToolNativeResponseV2,
  chatToAnthropicToolSecondRequestV2,
  crossGoogleToolFirstRequestV2,
  crossGoogleToolSecondRequestV2,
  RESPONSES_TO_GOOGLE_TOOL_CELL_V2,
  assertResponsesGoogleToolNativeHistoryV2,
  responsesToGoogleEchoedToolRequestV2,
  responsesToGoogleToolNativeResponseV2,
  responsesToGoogleToolRequestV2,
  responsesToAnthropicToolNativeResponseV2,
  responsesToAnthropicToolRequestV2,
  nativeResponseForGatewayCellV2,
  publicRequestForGatewayCellV2,
  assertGatewayCellNativeOutputCapV2,
  type GatewaySessionV2,
} from './gateway-cell-fixtures-v2.js';
import { createPrerequisitePortV2 } from './ports-v2.js';
import { assertPublicGatewayResponseV2 } from './public-response-v2.js';
import { createFinalEvidenceV2, createRunControllerV2 } from './run-controller-v2.js';
import { runGatewayArtifactCalls } from './gateway-artifact-run.js';

// These cases run serially. Each transcript gets a fresh key on the same CLI
// before it starts its controller, and only its own relay is bound per turn.
const transcriptCli = registerSharedBuiltCli('tokedex-post-sdk-cli-transcripts-');
async function transcriptGateway(id: string, session: GatewaySessionV2) {
  return (await transcriptCli()).session(id, session);
}

test('built Node CLI drives the current sealed OpenAI SDK to one offline final fetch', async () => {
  const fixture = await runtimeBinding();
  let gatewayDiagnostic = '';
  let finishProviderStream: (() => void) | undefined;
  const ports = createExternalGatewayExecutorPortsV2({
    compiled: fixture.compiled,
    caseBinding: fixture.caseBinding,
    binding: fixture.portBinding,
    nativeStream: true,
    rawFetch: async (requestInput, init) => {
      const request = requestInput instanceof Request ? requestInput : new Request(requestInput, init);
      assert.equal(request.url, 'https://api.openai.com/v1/responses');
      assert.equal(request.headers.get('authorization'), null, 'synthetic child credential must not reach parent transport');
      assert.equal((await request.clone().json() as { model?: unknown }).model, 'gpt-5.6-luna');
      const part = { type: 'output_text', text: 'built CLI', annotations: [] };
      const item = { type: 'message', id: 'msg-built-cli', role: 'assistant', status: 'completed', content: [part] };
      const response = { id: 'resp-built-cli', object: 'response', created_at: 1, model: 'gpt-5.6-luna', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
      const at = { output_index: 0, item_id: item.id, content_index: 0 };
      let sequence = 0;
      const frames = (events: readonly Record<string, unknown>[]) => new TextEncoder().encode(events.map((event) => `event: ${String(event['type'])}\ndata: ${JSON.stringify({ ...event, sequence_number: sequence++ })}\n\n`).join(''));
      return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(frames([
          { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
          { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
          { type: 'response.content_part.added', ...at, part: { ...part, text: '' } },
          { type: 'response.output_text.delta', ...at, delta: 'built CLI', logprobs: [] },
        ]));
        finishProviderStream = () => {
          controller.enqueue(frames([
            { type: 'response.output_text.done', ...at, text: 'built CLI', logprobs: [] },
            { type: 'response.content_part.done', ...at, part },
            { type: 'response.output_item.done', output_index: 0, item },
            { type: 'response.completed', response },
          ]));
          controller.close();
        };
      },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    gateway: builtCliGateway({
      homePrefix: 'tokedex-post-sdk-cli-',
      onError: (error) => { gatewayDiagnostic ||= error instanceof Error ? error.message : String(error); },
      drive: async ({ port, publicKey, output }) => {
        const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'openai/gpt-5.6-luna', messages: [{ role: 'user', content: 'hello' }], stream: true }),
        });
        if (response.status !== 200) throw new Error(`built CLI returned ${response.status}: ${await response.text()}`);
        assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
        const reader = response.body?.getReader();
        assert.ok(reader, 'built CLI response omitted a stream body');
        const first = await reader.read();
        assert.equal(first.done, false);
        assert.match(new TextDecoder().decode(first.value), /built CLI/);
        assert.ok(finishProviderStream, 'first delta arrived only after upstream EOF');
        finishProviderStream();
        const terminal = await reader.read();
        assert.match(new TextDecoder().decode(terminal.value), /\[DONE\]/);
        assert.ok(!output().includes('post-sdk-synthetic-openai-key'), 'synthetic provider credential appeared in CLI output');
        return 'passed';
      },
    }),
  });
  await runGatewayArtifactCalls({ fixture, ports, calls: 1, diagnostic: () => gatewayDiagnostic });
});

test('built Node CLI drives the selected Gemini 3.5 buffered cell to one offline final fetch', async () => {
  const fixture = await runtimeBinding({ groupId: 'google-gemini-3-5-flash-lite-generate-content', stream: false });
  let gatewayDiagnostic = '';
  const ports = createExternalGatewayExecutorPortsV2({
    compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding,
    rawFetch: async (requestInput, init) => {
      const request = requestInput instanceof Request ? requestInput : new Request(requestInput, init);
      assert.equal(request.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
      assert.equal(request.headers.get('x-goog-api-key'), null);
      return Response.json({ responseId: 'gemini-built-cli', modelVersion: 'gemini-3.5-flash-lite', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'built Gemini' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } });
    },
    gateway: builtCliGateway({
      homePrefix: 'tokedex-post-sdk-cli-gemini-',
      onError: (error) => { gatewayDiagnostic ||= error instanceof Error ? error.message : String(error); },
      drive: async ({ port, publicKey, output }) => {
        const response = await fetch(`http://127.0.0.1:${port}/v1/models/google/gemini-3.5-flash-lite:generateContent`, { method: 'POST', headers: { 'x-goog-api-key': publicKey, 'content-type': 'application/json' }, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }) });
        if (response.status !== 200) { gatewayDiagnostic = `built Gemini CLI returned ${response.status}: ${await response.text()}; ${output()}`; throw new Error(gatewayDiagnostic); }
        assert.equal((await response.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }> }).candidates?.[0]?.content?.parts?.[0]?.text, 'built Gemini');
        return 'passed';
      },
    }),
  });
  await runGatewayArtifactCalls({ fixture, ports, calls: 1, diagnostic: () => gatewayDiagnostic });
});

test('a shared built Node CLI keeps one cell\'s continuation and relay binding from the next', async () => {
  const cell = PUBLIC_TEXT_STREAM_REPRESENTATIVES_V2.find((entry) => entry.clientDialectId === 'openai.responses' && entry.providerDialectId === 'openai.responses' && !entry.stream);
  assert.ok(cell, 'the public inventory keeps a buffered native Responses cell');
  const shared = await startSharedBuiltCli('tokedex-post-sdk-cli-isolation-');
  onTestFinished(shared.close);
  const served: { publicKey: string; publicWire: string }[] = [];
  const nativeCalls = [0, 0];
  for (const index of [0, 1]) {
    const fixture = await runtimeBinding({ groupId: cell.groupId, stream: cell.stream });
    const ports = createExternalGatewayExecutorPortsV2({
      compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding, nativeStream: cell.stream,
      rawFetch: async () => { nativeCalls[index] = (nativeCalls[index] ?? 0) + 1; return nativeResponseForGatewayCellV2(nativeFixtureCell(cell)); },
      gateway: shared.gateway({
        id: cell.id, request: (publicKey) => publicRequestForGatewayCellV2(publicFixtureCell(cell), publicKey),
        assertPublicWire: (publicWire) => assertPublicGatewayResponseV2(cell, publicWire, 'offline'),
        onServed: (entry) => served.push(entry),
      }),
    });
    await runGatewayArtifactCalls({ fixture, ports, calls: 1 });
    assert.equal(existsSync(shared.bindingFile), false, 'a finished cell leaves no relay binding for the next');
  }
  const [first, second] = served;
  assert.ok(first !== undefined && second !== undefined);
  assert.notEqual(first.publicKey, second.publicKey, 'each cell mints its own inference key');
  const responseId = (JSON.parse(first.publicWire) as { id?: unknown }).id;
  assert.equal(typeof responseId, 'string');
  const continueAs = async (publicKey: string) => {
    const response = await fetch(`http://127.0.0.1:${shared.port}/v1/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: cell.publicModelId, input: 'continue', previous_response_id: responseId }),
    });
    return { status: response.status, body: await response.text() };
  };
  const foreign = await continueAs(second.publicKey);
  const own = await continueAs(first.publicKey);
  assert.equal(foreign.status, 404, `the next cell's key must not see the stored response: ${foreign.body}`);
  // The owner's key finds it; with no cell's binding active, its provider call is refused.
  assert.equal(own.status, 503, `the owning key must still find the stored response: ${own.body}`);
  assert.deepEqual(nativeCalls, [1, 1], 'a continuation after its cell reaches no relay');
});

test('built Node streamed Messages gateway forwards the normal headroom cap through the sealed relay', async () => {
  const cell = POST_SDK_OFFLINE_GATEWAY_CELLS_V2.find((entry) => entry.id === 'anthropic-messages-streamed')!;
  const fixture = await runtimeBinding({ groupId: cell.groupId, stream: true });
  const shared = await startSharedBuiltCli('tokedex-post-sdk-cli-headroom-');
  onTestFinished(shared.close);
  let nativeCalls = 0;
  const ports = createExternalGatewayExecutorPortsV2({
    compiled: fixture.compiled,
    caseBinding: fixture.caseBinding,
    binding: fixture.portBinding,
    nativeStream: true,
    gateway: shared.gateway({
      id: cell.id,
      request: (publicKey) => publicRequestForGatewayCellV2(cell, publicKey),
      assertPublicWire: (publicWire) => assertPublicGatewayResponseV2(cell, publicWire),
    }),
    rawFetch: async (input, init) => {
      nativeCalls += 1;
      const request = input instanceof Request ? input : new Request(input, init);
      assert.equal((await request.clone().json() as { max_tokens?: unknown }).max_tokens, 4096);
      await assertGatewayCellNativeOutputCapV2(cell, request);
      return nativeResponseForGatewayCellV2(cell);
    },
  });
  const prerequisite = createPrerequisitePortV2({ binding: fixture.portBinding, acquire: () => true });
  const controller = createRunControllerV2({ binding: fixture.binding, prerequisites: [prerequisite], transport: [ports.transport], executors: [ports.executor] });
  await controller.run({ caseId: fixture.caseBinding.authority.scenario.caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal });
  controller.finalize();
  assert.equal(nativeCalls, 1);
  const evidence = createFinalEvidenceV2(controller);
  assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1]);
});

test('built Node CLI preserves a derived Chat tool-result roundtrip to Anthropic', async () => {
  const cell = CHAT_TO_ANTHROPIC_TOOL_CELL_V2;
  const fixture = await runtimeBinding({ groupId: cell.groupId, stream: false, minCalls: 2, maxCalls: 2, behaviorContractIds: ['behavior.chat.history.v1', 'behavior.anthropic.messages.function-roundtrip.v1'] });
  let nativeCall = 0;
  let publicCall = 0;
  const gateway = await transcriptGateway(cell.id, {
    nextRequest: (previous, publicKey) => previous === undefined ? chatToAnthropicToolFirstRequestV2(publicKey) : chatToAnthropicToolSecondRequestV2(previous, publicKey),
    assertResponse: (wire) => {
      publicCall += 1;
      return assertChatToolPublicTurnV2(wire, publicCall);
    },
  });
  const ports = createExternalGatewayExecutorPortsV2({
    compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding, nativeStream: false,
    rawFetch: async (input, init) => {
      nativeCall += 1;
      const request = input instanceof Request ? input : new Request(input, init);
      const native = await request.clone().json() as { messages?: readonly unknown[] };
      if (nativeCall === 2) {
        assertChatToolNativeHistoryV2(native);
      }
      return chatToAnthropicToolNativeResponseV2(nativeCall);
    },
    gateway,
  });
  await runGatewayArtifactCalls({ fixture, ports, calls: 2 });
  assert.equal(nativeCall, 2);
});

for (const cell of [CHAT_TO_GOOGLE_TOOL_CELL_V2, MESSAGES_TO_GOOGLE_TOOL_CELL_V2]) {
  test(`built Node CLI preserves a derived signed Google tool-result roundtrip from ${cell.clientDialectId}`, async () => {
    const fixture = await runtimeBinding({
      groupId: cell.groupId,
      stream: false,
      minCalls: 2,
      maxCalls: 2,
      behaviorContractIds: [
        'behavior.chat.history.v1',
        'behavior.google.generate-content.function-roundtrip.v1',
        'behavior.google.generate-content.opaque-signed-tool-continuation.v1',
      ],
      parameterValues: [{
        behaviorContractId: 'behavior.google.generate-content.opaque-signed-tool-continuation.v1',
        parameterId: 'continuation.signed-state-kind',
        value: 'thought-signature',
      }],
    });
    const native = crossGoogleToolNativeFetchV2(cell);
    let publicCalls = 0;
    const gateway = await transcriptGateway(cell.id, {
      nextRequest: (previous, publicKey) => previous === undefined
        ? crossGoogleToolFirstRequestV2(cell, publicKey)
        : crossGoogleToolSecondRequestV2(cell, previous, publicKey),
      assertResponse: wire => assertCrossGoogleToolPublicTurnV2(cell, wire, ++publicCalls),
    });
    const ports = createExternalGatewayExecutorPortsV2({
      compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding, nativeStream: false, gateway,
      rawFetch: native.rawFetch,
    });
    await runGatewayArtifactCalls({ fixture, ports, calls: 2 });
    assert.equal(native.calls(), 2);
    assert.equal(publicCalls, 2);
  });
}

test('built Node CLI persists canonical Responses-to-Sonnet history across three turns', async () => {
  const cell = RESPONSES_TO_ANTHROPIC_TOOL_CELL_V2;
  const fixture = await runtimeBinding({ groupId: cell.groupId, stream: cell.stream, minCalls: 3, maxCalls: 3 });
  let nativeCalls = 0;
  let publicCalls = 0;
  const gateway = await transcriptGateway(cell.id, {
    nextRequest: responsesToAnthropicToolRequestV2,
    assertResponse: (wire) => {
      publicCalls += 1;
      const response = JSON.parse(wire) as {
        id?: unknown;
        status?: unknown;
        output?: readonly {
          type?: unknown;
          status?: unknown;
          call_id?: unknown;
          name?: unknown;
          arguments?: unknown;
          content?: readonly { type?: unknown; text?: unknown }[];
        }[];
      };
      assert.equal(typeof response.id, 'string', 'Responses turn omitted a public response id');
      assert.equal(response.status, 'completed', 'Responses turn omitted its completed terminal status');
      if (publicCalls === 1) {
        const call = response.output?.find((item) => item.type === 'function_call');
        assert.equal(call?.status, 'completed', 'function call omitted its completed terminal status');
        assert.equal(typeof call?.call_id, 'string', 'function call omitted its call ID');
        assert.notEqual(call?.call_id, '', 'function call emitted an empty call ID');
        assert.equal(call?.name, 'get_weather');
        assert.deepEqual(JSON.parse(String(call?.arguments)), { city: 'Paris' });
      } else {
        const message = response.output?.find((item) => item.type === 'message');
        assert.equal(message?.status, 'completed', 'terminal message omitted its completed status');
        assert.equal(message?.content?.[0]?.type, 'output_text');
        assert.equal(message?.content?.[0]?.text, publicCalls === 2 ? 'Paris is 22C.' : 'Summary: Paris is 22C.');
      }
      return publicCalls === 3 ? 'passed' : 'continue';
    },
  });
  const ports = createExternalGatewayExecutorPortsV2({
    compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding, nativeStream: cell.stream, gateway,
    rawFetch: async (input, init) => {
      nativeCalls += 1;
      const request = input instanceof Request ? input : new Request(input, init);
      assert.equal(request.url, 'https://api.anthropic.com/v1/messages');
      assert.equal(request.headers.get('x-api-key'), null);
      if (nativeCalls > 1) assertResponsesToolNativeHistoryV2(await request.clone().json() as { messages?: readonly unknown[] }, nativeCalls);
      return responsesToAnthropicToolNativeResponseV2(nativeCalls);
    },
  });
  await runGatewayArtifactCalls({ fixture, ports, calls: 3 });
  assert.equal(nativeCalls, 3);
  assert.equal(publicCalls, 3);
});

test('built Node CLI persists streamed Responses-to-Google signed tool history across three turns', async () => {
  const cell = RESPONSES_TO_GOOGLE_TOOL_CELL_V2;
  const fixture = await runtimeBinding({ groupId: cell.groupId, stream: true, minCalls: 3, maxCalls: 3, behaviorContractIds: ['behavior.chat.history.v1', 'behavior.google.generate-content.streaming.v1', 'behavior.google.generate-content.function-roundtrip.v1', 'behavior.google.generate-content.opaque-signed-tool-continuation.v1'], parameterValues: [{ behaviorContractId: 'behavior.google.generate-content.opaque-signed-tool-continuation.v1', parameterId: 'continuation.signed-state-kind', value: 'thought-signature' }] });
  let nativeCalls = 0;
  let publicCalls = 0;
  const gateway = await transcriptGateway(cell.id, {
    nextRequest: responsesToGoogleToolRequestV2,
    assertResponse: (wire) => {
      publicCalls += 1;
      assert.match(wire, /response\.completed/u, `streamed Responses turn omitted terminal persistence: ${wire}`);
      assert.match(wire, /"id":"resp_/u, 'streamed Responses turn omitted a public response id');
      if (publicCalls === 1) assert.match(wire, /thought_signature/u, 'signed Google function call was not preserved on the public Responses carrier');
      return publicCalls === 3 ? 'passed' : 'continue';
    },
  });
  const ports = createExternalGatewayExecutorPortsV2({
    compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding, nativeStream: true, gateway,
    rawFetch: async (input, init) => {
      nativeCalls += 1;
      const request = input instanceof Request ? input : new Request(input, init);
      assert.equal(request.url, `https://generativelanguage.googleapis.com/v1beta/models/${cell.nativeModel}:streamGenerateContent?alt=sse`);
      assert.equal(request.headers.get('x-goog-api-key'), null);
      if (nativeCalls > 1) assertResponsesGoogleToolNativeHistoryV2(await request.clone().json() as { contents?: readonly unknown[] }, nativeCalls);
      return responsesToGoogleToolNativeResponseV2(nativeCalls);
    },
  });
  await runGatewayArtifactCalls({ fixture, ports, calls: 3 });
  assert.equal(nativeCalls, 3);
  assert.equal(publicCalls, 3);
});

test('built Node CLI replays a client-echoed signed Responses function item to Google without continuation lookup', async () => {
  const cell = RESPONSES_TO_GOOGLE_TOOL_CELL_V2;
  const fixture = await runtimeBinding({ groupId: cell.groupId, stream: true, minCalls: 2, maxCalls: 2, behaviorContractIds: ['behavior.chat.history.v1', 'behavior.google.generate-content.streaming.v1', 'behavior.google.generate-content.function-roundtrip.v1', 'behavior.google.generate-content.opaque-signed-tool-continuation.v1'], parameterValues: [{ behaviorContractId: 'behavior.google.generate-content.opaque-signed-tool-continuation.v1', parameterId: 'continuation.signed-state-kind', value: 'thought-signature' }] });
  let nativeCalls = 0;
  let publicCalls = 0;
  let secondNative: { contents?: readonly unknown[] } | undefined;
  let echoedCallId: string | undefined;
  const gateway = await transcriptGateway(cell.id, {
    nextRequest: responsesToGoogleEchoedToolRequestV2,
    assertResponse: (wire) => {
      publicCalls += 1;
      assert.match(wire, /response\.completed/u);
      if (publicCalls === 1) {
        echoedCallId = wire.match(/"call_id":"([^"]+)"/u)?.[1];
        assert.ok(echoedCallId, 'first public Responses wire omitted a function call ID');
      }
      return publicCalls === 2 ? 'passed' : 'continue';
    },
  });
  const ports = createExternalGatewayExecutorPortsV2({
    compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding, nativeStream: true, gateway,
    rawFetch: async (input, init) => {
      nativeCalls += 1;
      const request = input instanceof Request ? input : new Request(input, init);
      if (nativeCalls === 2) secondNative = await request.clone().json() as { contents?: readonly unknown[] };
      return responsesToGoogleToolNativeResponseV2(nativeCalls);
    },
  });
  await runGatewayArtifactCalls({ fixture, ports, calls: 2 });
  assert.deepEqual([nativeCalls, publicCalls], [2, 2]);
  assertResponsesGoogleToolNativeHistoryV2(secondNative ?? {}, 2, echoedCallId);
});

test('built Node CLI preserves same-native custom grammar, choice, SSE and echoed replay', async () => {
  const cell = POST_SDK_OFFLINE_GATEWAY_CELLS_V2.find((entry) => entry.id === 'openai-responses-streamed')!;
  const fixture = await runtimeBinding({ groupId: cell.groupId, stream: true, minCalls: 2, maxCalls: 2, behaviorContractIds: CUSTOM_TOOL_BEHAVIORS });
  const custom = createCustomToolGatewayFixture(cell);
  const gateway = await transcriptGateway(cell.id, custom.session);
  const ports = createExternalGatewayExecutorPortsV2({
    compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding, nativeStream: true, gateway, rawFetch: custom.rawFetch,
  });
  await runGatewayArtifactCalls({ fixture, ports, calls: 2 });
  custom.assertComplete();
});

for (const mode of ['plain', 'cache', 'default'] as const) test(`built Node CLI preserves same-native namespaced custom grammar, choice, SSE and echoed replay${mode === 'cache' ? ' with explicit cache and all_turns reasoning' : mode === 'default' ? ' with Sol Codex defaults' : ''}`, async () => {
  const explicitCache = mode === 'cache';
  const cell = mode === 'default' ? NATIVE_RESPONSES_DEFAULT_GATEWAY_CELL : POST_SDK_OFFLINE_GATEWAY_CELLS_V2.find((entry) => entry.id === 'openai-responses-streamed')!;
  const fixture = await runtimeBinding({ groupId: cell.groupId, stream: true, minCalls: 3, maxCalls: 3, behaviorContractIds: mode === 'default' ? NATIVE_RESPONSES_DEFAULT_BEHAVIORS : explicitCache ? [...NAMESPACED_CUSTOM_TOOL_BEHAVIORS, EXPLICIT_CACHE_BEHAVIOR, 'behavior.openai.responses.reasoning.v1', ALL_TURNS_REASONING_BEHAVIOR] : NAMESPACED_CUSTOM_TOOL_BEHAVIORS, ...(mode === 'default' ? { parameterValues: NATIVE_RESPONSES_DEFAULT_PARAMETERS } : explicitCache ? { parameterValues: [...EXPLICIT_CACHE_PARAMETERS, ...ALL_TURNS_REASONING_PARAMETERS] } : {}) });
  const custom = createNamespacedCustomToolGatewayFixture(cell, explicitCache, mode === 'default');
  const gateway = await transcriptGateway(cell.id, custom.session);
  const ports = createExternalGatewayExecutorPortsV2({
    compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding, nativeStream: true, gateway, rawFetch: custom.rawFetch,
  });
  await runGatewayArtifactCalls({ fixture, ports, calls: 3 });
  custom.assertComplete();
});
