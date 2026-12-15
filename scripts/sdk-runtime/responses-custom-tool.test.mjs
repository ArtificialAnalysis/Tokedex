import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, test } from 'vitest';
import { validateCatalogueFile } from '../../typescript/packages/provider-configuration/dist/catalogue-file.js';
import { cataloguePath, fixtureCredentials, retainAuthorityClosure } from './authority.mjs';
import { nativeFixture, responseText } from './fixtures.mjs';
import { consumeGateway } from './gateway-consumer.mjs';
import { SURFACES } from './live-cell.mjs';
import { assertLiveDispatch, dispatchesOf } from './live-support.mjs';
import { closeConsumers, consume } from './parity.mjs';

const { compiled } = validateCatalogueFile(JSON.parse(await readFile(cataloguePath, 'utf8')));
const dialect = 'google.generate-content';
const customOperation = (operation) => operation.providerDialectId === dialect
  && operation.effectiveBehaviorBindings.some(({ behaviorContractId }) => behaviorContractId === 'behavior.google.generate-content.custom-roundtrip.v1');
// The real authorizer exchanges this ephemeral service account for a recorded token.
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const serviceAccount = JSON.stringify({
  type: 'service_account', private_key_id: 'fixture-key-id', client_email: 'fixture-robot@fixture-project.iam.gserviceaccount.example',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
});
const token = { json: { access_token: 'fixture-token', expires_in: 3600, token_type: 'Bearer' } };
function pinnedTarget(deployment, group) {
  const operation = deployment.operations.find(({ operationId }) => operationId === group.operation.operationId);
  const tokenEndpoint = operation.authProfile?.tokenEndpoint;
  const cell = { ...deployment, dialect: operation.providerDialectId, tokenEndpoint, upstreamModelId: deployment.wireModelId ?? deployment.upstreamModelId };
  // Retain the real Group, but give only the pinned deployment credentials.
  const authority = retainAuthorityClosure(compiled, [group.groupId]);
  const credentials = fixtureCredentials({ deployments: [deployment] }, tokenEndpoint ? serviceAccount : 'fixture-key');
  return { cell, model: group.publicModelId, authority, credentials };
}
const targets = compiled.deployments.filter((deployment) => deployment.enabled && deployment.operations.some(customOperation)).map((deployment) => {
  const group = compiled.deploymentGroups.find((candidate) => candidate.enabled
    && candidate.clientDialectId === 'openai.responses' && candidate.deploymentIds.includes(deployment.deploymentId));
  assert.ok(group, `Responses Group for ${deployment.deploymentId}`);
  // A provider-specific alternate is reached through its listed address.
  assert.ok(group.discovery.listed || compiled.deploymentGroups.some((root) => root.enabled && root.discovery.listed
    && root.clientDialectId === group.clientDialectId && root.publicModelId === group.publicModelId
    && root.routing.whenUnavailableGroupId === group.groupId), `listed Responses Group for ${deployment.deploymentId}`);
  return pinnedTarget(deployment, group);
});
const vertex = targets.filter(({ cell }) => cell.tokenEndpoint !== undefined);
const studio = targets.filter(({ cell }) => cell.tokenEndpoint === undefined);
assert.ok(vertex.length, 'Vertex deployment with a reviewed custom tool round trip');
assert.ok(studio.length, 'Google AI Studio deployment with a reviewed custom tool round trip');

// Chat callers send their own history. For Responses callers select a stateless
// host so the second request must carry the call and result even with store enabled.
function directTarget(providerDialect, contract, client = 'openai.responses') {
  const group = compiled.deploymentGroups.find(({ enabled, discovery, clientDialectId, deploymentIds, operation }) =>
    enabled && discovery.listed && clientDialectId === client && deploymentIds.length === 1
    && operation.providerDialectId === providerDialect
    && (client !== 'openai.responses' || operation.continuationPolicyId === 'canonical-history')
    && !operation.requiresExplicitToolChoice
    && operation.effectiveBehaviorBindings.some(({ behaviorContractId }) => behaviorContractId === contract));
  assert.ok(group, `listed ${client} Group with ${contract}`);
  const deployment = compiled.deployments.find(({ deploymentId, enabled }) => enabled && deploymentId === group.deploymentIds[0]);
  assert.ok(deployment, `enabled deployment for ${group.groupId}`);
  return pinnedTarget(deployment, group);
}
const responses = directTarget('openai.responses', 'behavior.openai.responses.translated.custom-roundtrip.v1');
const chat = directTarget('openai.chat-completions', 'behavior.openai.chat-completions.custom-roundtrip.v1');
const chatClient = directTarget('openai.chat-completions', 'behavior.openai.chat-completions.custom-roundtrip.v1', 'openai.chat-completions');
const nativeChat = directTarget('openai.responses', 'behavior.openai.responses.custom-roundtrip.v1', 'openai.chat-completions');
const name = 'apply_patch';
const patch = '*** Begin Patch\n+"quoted" \\ λ\n*** End Patch\n';

function toolFixture(cell, streamed, identity) {
  const { json } = nativeFixture(cell, false);
  if (cell.dialect !== dialect) return functionFixture(json, streamed, identity.id);
  json.responseId = 'fixture-call';
  json.candidates[0].content.parts = [{ functionCall: { ...identity, name, args: { input: patch } }, thoughtSignature: 'c2ln' }];
  return streamed ? { text: `data: ${JSON.stringify(json)}\n\n` } : { json };
}

function functionFixture(json, streamed, id) {
  const args = JSON.stringify({ input: patch });
  const split = args.indexOf('\\n') + 1;
  const deltas = [args.slice(0, split), args.slice(split)];
  const frame = (data) => `data: ${JSON.stringify(data)}\n\n`;
  if (json.choices) {
    const call = { id, type: 'function', function: { name, arguments: args } };
    json.choices = [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }];
    if (!streamed) return { json };
    const base = { id: json.id, object: 'chat.completion.chunk', created: json.created, model: json.model };
    const chunk = (delta, finish_reason = null) => frame({ ...base, choices: [{ index: 0, delta, finish_reason }] });
    return { text: chunk({ role: 'assistant', tool_calls: [{ index: 0, ...call, function: { name, arguments: deltas[0] } }] })
      + chunk({ tool_calls: [{ index: 0, function: { arguments: deltas[1] } }] })
      + chunk({}, 'tool_calls') + frame({ ...base, choices: [], usage: json.usage }) + 'data: [DONE]\n\n' };
  }
  const item = { type: 'function_call', id: 'fc_fixture', call_id: id, name, arguments: args, status: 'completed' };
  json.id = 'resp_call';
  json.output = [item];
  if (!streamed) return { json };
  return { text: [
    { type: 'response.created', response: { ...json, status: 'in_progress', output: [], usage: null } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
    ...deltas.map((delta) => ({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta })),
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, name, arguments: args },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: json },
  ].map((event, sequence_number) => `event: ${event.type}\n` + frame({ ...event, sequence_number })).join('') };
}

function assertFunctionReplay(cell, request, continuation, id) {
  const chatWire = cell.dialect === 'openai.chat-completions';
  assert.notEqual(request.store, true);
  assert.equal(continuation.previous_response_id, undefined);
  assert.equal(request.tools.length, 1);
  const [tool] = request.tools;
  assert.equal(tool.type, 'function');
  const declaration = chatWire ? tool.function : tool;
  assert.equal(declaration.name, name);
  assert.deepEqual(declaration.parameters.properties, { input: { type: 'string' } });
  assert.deepEqual(declaration.parameters.required, ['input']);
  const [assistant, result] = (chatWire ? continuation.messages : continuation.input).slice(-2);
  const call = chatWire ? assistant.tool_calls[0] : assistant;
  const replay = chatWire ? call.function : call;
  assert.equal(replay.name, name);
  assert.deepEqual(JSON.parse(replay.arguments), { input: patch });
  if (chatWire) {
    assert.equal(assistant.role, 'assistant');
    assert.equal(assistant.tool_calls.length, 1);
    assert.equal(call.type, 'function');
    assert.equal(call.id, id);
    assert.equal(result.role, 'tool');
    assert.equal(result.tool_call_id, id);
    assert.equal(result.content, 'Applied.');
  } else {
    assert.deepEqual(request.tool_choice, { type: 'allowed_tools', mode: 'required', tools: [{ type: 'function', name }] });
    assert.equal(call.type, 'function_call');
    assert.equal(call.call_id, id);
    assert.equal(result.type, 'function_call_output');
    assert.equal(result.call_id, id);
    assert.equal(result.output, 'Applied.');
  }
}

function assertDispatches({ cell, credentials }, requests, identity, streamed) {
  assertLiveDispatch(cell, requests, 2, streamed, credentials);
  const dispatches = dispatchesOf(cell, requests);
  assert.equal(dispatches.length, 2);
  const [request, continuation] = dispatches.map(({ body }) => body);
  if (cell.dialect !== dialect) return assertFunctionReplay(cell, request, continuation, identity.id);
  for (const body of [request, continuation]) assert.equal(body.generationConfig.thinkingConfig.thinkingLevel.toLowerCase(), 'high');
  const [declaration] = request.tools[0].functionDeclarations;
  assert.equal(declaration.name, name);
  assert.deepEqual(declaration.parametersJsonSchema.properties, { input: { type: 'string' } });
  assert.deepEqual(declaration.parametersJsonSchema.required, ['input']);
  assert.equal(request.toolConfig.functionCallingConfig.mode, 'ANY');
  assert.equal(continuation.toolConfig.functionCallingConfig.mode, 'NONE');
  // A router-generated ID belongs to the caller. Only a provider-issued ID
  // goes back to Gemini on the call and the matching result.
  assert.deepEqual(continuation.contents, [
    { role: 'user', parts: [{ text: 'Patch it.' }] },
    { role: 'model', parts: [{ functionCall: { ...identity, name, args: { input: patch } }, thoughtSignature: btoa('skip_thought_signature_validator') }] },
    { role: 'user', parts: [{ functionResponse: { ...identity, name, response: { result: 'Applied.' } } }] },
  ]);
}

function assertStream(events, call) {
  assert.ok(!events.some(({ type }) => type.startsWith('response.function_call_arguments.')));
  const items = events.filter((event) => event.type === 'response.output_item.added' || event.type === 'response.output_item.done')
    .map((event) => event.item);
  assert.deepEqual(items.map((item) => item.call_id), [call.call_id, call.call_id]);
  assert.ok(items.every((item) => item.type === 'custom_tool_call' && !('providerState' in item) && !('provider_state' in item)));
  assert.equal(items[0].input, '');
  assert.equal(items[1].input, patch);
  assert.equal(events.filter((event) => event.type === 'response.custom_tool_call_input.delta').map(({ delta }) => delta).join(''), patch);
  assert.deepEqual(events.filter((event) => event.type === 'response.custom_tool_call_input.done').map(({ input }) => input), [patch]);
}

function runner(surface, { authority, credentials, cell }) {
  return (fidelity, calls, fixtures) => {
    const command = { authority, credentials, providers: [cell.providerId], fixtures };
    return surface === 'gateway'
      ? consumeGateway({ ...command, calls, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } })
      : consume(surface, { ...command, calls: calls.map((call) => ({ ...call, fidelity, observeFidelity: true })) });
  };
}

async function verifyToolRoundtrip(surface, target) {
  const { cell, model } = target;
  const google = cell.dialect === dialect;
  // Automatic routes send an explicit ranked effort, even if the caller omitted it.
  const base = { model, ...(google ? { reasoning: { effort: 'high' } } : {}), tools: [{ type: 'custom', name }] };
  const run = runner(surface, target);
  for (const streamed of [false, true]) {
    const operation = streamed ? 'native.responses.stream' : 'native.responses.create';
    const start = { operation, input: { ...base, input: 'Patch it.', store: true } };
    if (google) start.input.tool_choice = 'required';
    if (cell.dialect === 'openai.responses') {
      start.input.tool_choice = { type: 'allowed_tools', mode: 'required', tools: [{ type: 'custom', name }] };
    }
    const follow = { operation, input: { ...base, previous_response_id: '$previous', ...(google ? { tool_choice: 'none' } : {}), store: false,
      input: [{ type: 'custom_tool_call_output', call_id: '$nativeCallId', output: 'Applied.' }] } };
    for (const identity of google ? [{ id: 'provider-call' }, {}] : [{ id: 'provider-call' }]) {
      const fixtures = [toolFixture(cell, streamed, identity), nativeFixture(cell, streamed, 'Done.')];
      if (cell.tokenEndpoint) fixtures.unshift(token);
      const output = await run('best_effort', [start, follow], fixtures);
      assert.equal(output.ok, true, `${cell.deploymentId} ${operation}: ${JSON.stringify(output.error)}`);
      assertDispatches(target, output.requests, identity, streamed);
      if (surface === 'gateway') {
        assert.equal(output.servedDeployment, cell.deploymentId);
        assert.equal(output.servedProvider, cell.providerId);
      } else {
        assert.deepEqual(output.served.map(({ deployment }) => deployment), [cell.deploymentId, cell.deploymentId]);
      }
      const report = surface === 'gateway' ? output.fidelityReport : output.decisions.at(-1);
      assert.equal(report.policy, 'best_effort');
      const codes = report.degradations.map(({ code }) => code);
      if (google) {
        assert.ok(codes.includes('provider.degradation.google.custom_tool_as_string_function'));
        assert.ok(codes.includes('provider.degradation.google.thought_signature_substituted'));
      } else {
        assert.ok(codes.includes('provider.degradation.openai.custom_tool_as_string_function'));
      }
      const [first, last] = output.result.map((result) => streamed ? result.find((event) => event.type === 'response.completed').response : result);
      assert.equal(first.output.length, 1);
      const [call] = first.output;
      assert.equal(call.type, 'custom_tool_call');
      assert.equal(call.name, name);
      assert.equal(call.input, patch);
      assert.ok(call.call_id);
      if (identity.id) assert.equal(call.call_id, identity.id);
      if (streamed) assertStream(output.result[0], call);
      assert.equal(responseText(last), 'Done.');
    }
    const refused = await run('strict', [start], []);
    assert.equal(refused.ok, false);
    assert.ok(['UnsupportedRequest', 'FidelityError', 'unsupported'].includes(refused.error.kind ?? refused.error.code), JSON.stringify(refused.error));
    assert.match(refused.error.message, /\btools?\b/iu);
    assert.equal(refused.requests.length, 0);
  }
}

function nativeCustomFixture(cell, streamed, id) {
  const { json } = nativeFixture(cell, false);
  const item = { type: 'custom_tool_call', id: 'ctc_fixture', call_id: id, name, input: patch, status: 'completed' };
  json.output = [item];
  if (!streamed) return { json };
  return { text: [
    { type: 'response.created', response: { ...json, status: 'in_progress', output: [], usage: null } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, input: '', status: 'in_progress' } },
    { type: 'response.custom_tool_call_input.delta', output_index: 0, item_id: item.id, delta: patch },
    { type: 'response.custom_tool_call_input.done', output_index: 0, item_id: item.id, input: patch },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: json },
  ].map((event, sequence_number) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join('') };
}

async function verifyChatCustomTool(surface, target) {
  const { cell, credentials, model } = target;
  const native = cell.dialect === 'openai.responses';
  const tools = [{ type: 'custom', custom: { name, description: 'Apply the patch verbatim.' } }];
  const messages = [{ role: 'user', content: 'Patch it.' }];
  const id = 'provider-call';
  const run = runner(surface, target);
  for (const streamed of [false, true]) {
    const operation = streamed ? 'native.chat.completions.stream' : 'native.chat.completions.create';
    const start = { operation, input: { model, messages, tools } };
    const follow = { operation, input: { model, tools, messages: [...messages,
      { role: 'assistant', content: null, tool_calls: [{ type: 'custom', id: '$nativeCallId', custom: { name, input: patch } }] },
      { role: 'tool', tool_call_id: '$nativeCallId', content: 'Applied.' },
    ] } };
    if (!native) {
      const refused = await run('strict', [start], []);
      assert.equal(refused.ok, false);
      assert.equal(refused.requests.length, 0);
      assert.match(JSON.stringify(refused.error), /custom.tool|only at best effort/iu);
    }
    const fixture = native ? nativeCustomFixture(cell, streamed, id) : toolFixture(cell, streamed, { id });
    const output = await run(native ? 'strict' : 'best_effort', [start, follow], [fixture, nativeFixture(cell, streamed, 'Done.')]);
    assert.equal(output.ok, true, JSON.stringify(output.error));
    if (native) {
      assertLiveDispatch(cell, output.requests, 2, streamed, credentials);
      const [request, continuation] = output.requests.map(({ body }) => body);
      assert.equal(request.tools[0].type, 'custom');
      const [call, result] = continuation.input.slice(-2);
      assert.equal(call.type, 'custom_tool_call');
      assert.equal(call.call_id, id);
      assert.equal(call.input, patch);
      assert.equal(result.type, 'custom_tool_call_output');
      assert.equal(result.call_id, id);
      assert.equal(result.output, 'Applied.');
    } else {
      assertDispatches(target, output.requests, { id }, streamed);
      const report = surface === 'gateway' ? output.fidelityReport : output.decisions.at(-1);
      assert.ok(report.degradations.some(({ code }) => code === 'provider.degradation.openai.custom_tool_as_string_function'));
    }
    const [first, last] = output.result;
    const parts = streamed ? first.flatMap((event) => event.choices[0]?.delta.tool_calls ?? []) : first.choices[0].message.tool_calls;
    assert.equal(parts[0].id, id);
    assert.equal(parts[0].type, 'custom');
    assert.ok(parts.every((part) => !('function' in part)));
    assert.equal(parts.map((part) => part.custom.name).join(''), name);
    assert.equal(parts.map((part) => part.custom.input).join(''), patch);
    assert.equal(streamed ? last.map((event) => event.choices[0]?.delta.content).join('') : last.choices[0].message.content, 'Done.');
  }
}

afterAll(closeConsumers);
for (const surface of SURFACES) {
  test(`${surface} translates Chat custom tools and their results only at best effort`, async () => {
    await verifyChatCustomTool(surface, chatClient);
  });
  test(`${surface} preserves Chat custom tools on native Responses`, async () => {
    await verifyChatCustomTool(surface, nativeChat);
  });
  test(`${surface} translates Responses custom tools over stateless Responses only at best effort`, async () => {
    await verifyToolRoundtrip(surface, responses);
  });
  test(`${surface} translates Responses custom tools over Chat Completions only at best effort`, async () => {
    await verifyToolRoundtrip(surface, chat);
  });
  test(`${surface} translates Responses custom tools over Vertex only at best effort`, async () => {
    for (const target of vertex) await verifyToolRoundtrip(surface, target);
  });
  test(`${surface} translates Responses custom tools over Google AI Studio only at best effort`, async () => {
    for (const target of studio) await verifyToolRoundtrip(surface, target);
  });
}
