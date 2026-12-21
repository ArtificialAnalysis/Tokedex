import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { ANTHROPIC_FILES_API_BETA } from '@tokedex/codecs/anthropic';
import { FidelityError } from '@tokedex/core/ir';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { getCompiledProviderConfiguration } from '../../../provider-runtime-assets/src/compiled-runtime-authority.js';
import { createEngineClient } from '../serving/client.fixtures.js';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();

// A provider file ID reaches only the provider and account that hold it. The
// EngineClient serves the bundled catalogue; every upstream call is answered by a
// fetch stub, so nothing leaves the process.

interface Sent {
  readonly url: string;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

interface Served {
  readonly model: string;
  readonly credentials: readonly string[];
}

const deployments = new Map(COMPILED_PROVIDER_CONFIGURATION.deployments.map((deployment) => [deployment.deploymentId, deployment]));

/**
 * A catalogue model whose `clientDialectId` Group reads files and dispatches
 * only to `providerId` over `providerDialectId`, on environment credentials
 * and with no fallback, chosen by those properties rather than by name.
 */
function servedModel(clientDialectId: string, providerId: string, providerDialectId: string, capabilities: readonly string[] = ['input.file', 'input.image']): Served | undefined {
  for (const group of COMPILED_PROVIDER_CONFIGURATION.deploymentGroups) {
    if (!group.enabled || group.clientDialectId !== clientDialectId || !capabilities.every((capability) => group.capabilities.includes(capability))
      || group.routing.fallbackRules.length > 0 || group.routing.capabilityRoutes !== undefined) continue;
    const served = group.deploymentIds.map((id) => deployments.get(id));
    if (served.length > 0 && served.every((deployment) => deployment !== undefined && deployment.providerId === providerId
      && deployment.credentialResolverRef.kind === 'environment' && Object.keys(deployment.slotResolverRefs ?? {}).length === 0
      && deployment.operations.some((operation) => operation.operationId === singleWireOperation(group).operationId && operation.providerDialectId === providerDialectId))) {
      return { model: group.publicModelId, credentials: [...new Set(served.map((deployment) => deployment!.credentialResolverRef.reference))] };
    }
  }
  return undefined;
}

const capabilityOf = new Map(COMPILED_PROVIDER_CONFIGURATION.behaviorContractDefinitions.map((definition) => [definition.behaviorContractId, definition.capabilityId]));

/**
 * A member of a catalogue Group on `clientDialectId` that itself reads files
 * and images over `providerDialectId`, on environment credentials. The Group
 * may span hosts that read neither, so only that member's key is supplied.
 */
function servedThrough(clientDialectId: string, providerDialectId: string, capabilities: readonly string[] = ['input.file', 'input.image']): (Served & { readonly providerId: string }) | undefined {
  for (const group of COMPILED_PROVIDER_CONFIGURATION.deploymentGroups) {
    if (!group.enabled || group.clientDialectId !== clientDialectId || !capabilities.every((capability) => group.capabilities.includes(capability))
      || group.routing.fallbackRules.length > 0 || group.routing.capabilityRoutes !== undefined) continue;
    for (const deployment of group.deploymentIds.map((id) => deployments.get(id))) {
      if (deployment === undefined || deployment.credentialResolverRef.kind !== 'environment' || Object.keys(deployment.slotResolverRefs ?? {}).length > 0) continue;
      const operation = deployment.operations.find((candidate) => candidate.operationId === singleWireOperation(group).operationId && candidate.providerDialectId === providerDialectId);
      const reads = new Set(operation?.effectiveBehaviorBindings.map((binding) => capabilityOf.get(binding.behaviorContractId)));
      if (operation !== undefined && capabilities.every((capability) => reads.has(capability))) {
        return { model: group.publicModelId, credentials: [deployment.credentialResolverRef.reference], providerId: deployment.providerId };
      }
    }
  }
  return undefined;
}

function upstream(reply: (sent: Sent) => Response): { readonly fetch: typeof fetch; readonly sent: Sent[] } {
  const sent: Sent[] = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const entry = { url: request.url, headers: request.headers, body: JSON.parse(await request.text()) as Record<string, unknown> };
    sent.push(entry);
    return reply(entry);
  }) as typeof fetch;
  return { fetch: fetchStub, sent };
}

const CHAT_COMPLETION = { id: 'chatcmpl_files', object: 'chat.completion', created: 1, model: 'fixture-upstream', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'read it' } }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } };
const RESPONSE = { id: 'resp_files', object: 'response', created_at: 1, model: 'fixture-upstream', status: 'completed', output: [{ type: 'message', id: 'msg_files', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'read it', annotations: [] }] }], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } };
const MESSAGE = { id: 'msg_files', type: 'message', role: 'assistant', model: 'fixture-upstream', content: [{ type: 'text', text: 'read it' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 } };

const credentialsFor = (served: Served) => Object.fromEntries(served.credentials.map((name) => [name, 'catalogue-key']));
const lacking = (what: string) => `no catalogue model ${what}`;

describe('EngineClient provider file references', () => {
  const chat = servedThrough('openai.chat-completions', 'openai.chat-completions');
  const openAiResponses = servedModel('openai.responses', 'openai', 'openai.responses');
  const anthropicMessages = servedModel('openai.responses', 'anthropic', 'anthropic.messages');



  const interpreter = servedModel('openai.responses', 'openai', 'openai.responses', ['tools.code-interpreter']);
  it.skipIf(interpreter === undefined ? lacking('served by OpenAI Responses alone with Code Interpreter') : false)('sends a Code Interpreter container\'s files to an OpenAI Responses model on its one account, buffered and streamed', async () => {
    const streamed = (body: Record<string, unknown>) => new Response([
      `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', sequence_number: 0, response: { ...RESPONSE, status: 'in_progress', output: [] } })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', sequence_number: 1, response: { ...RESPONSE, model: body['model'] } })}\n\n`,
    ].join(''), { headers: { 'content-type': 'text/event-stream' } });
    const server = upstream((sent) => sent.body['stream'] === true ? streamed(sent.body) : Response.json(RESPONSE));
    const router = createEngineClient({ fetch: server.fetch, credentials: credentialsFor(interpreter!) });
    const request = { model: interpreter!.model, input: 'Chart the data.', tools: [{ type: 'code_interpreter' as const, container: { type: 'auto' as const, fileIds: ['file-data'] } }] };
    await router.respond(request);
    for await (const _event of router.streamResponse(request)) { /* drain */ }
    assert.equal(server.sent.length, 2);
    for (const sent of server.sent) assert.deepEqual(sent.body['tools'], [{ type: 'code_interpreter', container: { type: 'auto', file_ids: ['file-data'] } }]);
    assert.equal(new Set(server.sent.map((sent) => sent.headers.get('authorization'))).size, 1);
  });

  it.skipIf(anthropicMessages === undefined ? lacking('served by Anthropic Messages alone') : false)('sends an Anthropic-owned file to an Anthropic Messages model as a Files API source, with the Files API beta', async () => {
    const server = upstream(() => Response.json(MESSAGE));
    const router = createEngineClient({ fetch: server.fetch, credentials: credentialsFor(anthropicMessages!) });
    await router.respond({ model: anthropicMessages!.model, maxOutputTokens: 64, input: [{ type: 'message', role: 'user', content: [
      { type: 'input_text', text: 'Describe these.' },
      { type: 'input_image', source: { type: 'file_id', fileId: 'file_image', provider: 'anthropic' } },
      { type: 'input_file', source: { type: 'file_id', fileId: 'file_document', provider: 'anthropic', mediaType: 'application/pdf' } },
    ] }] });
    assert.equal(server.sent.length, 1);
    assert.match(server.sent[0]!.url, /\/v1\/messages$/u);
    assert.ok(server.sent[0]!.headers.get('anthropic-beta')?.split(',').includes(ANTHROPIC_FILES_API_BETA));
    assert.deepEqual((server.sent[0]!.body['messages'] as { content: unknown[] }[])[0]!.content.slice(1), [
      { type: 'image', source: { type: 'file', file_id: 'file_image' } },
      { type: 'document', source: { type: 'file', file_id: 'file_document' } },
    ]);
  });

  it.skipIf(chat === undefined || anthropicMessages === undefined ? lacking('reading files on a Chat host, or served by Anthropic Messages alone') : false)('refuses a file reference an addressed model cannot read, with no upstream call', async () => {
    const server = upstream(() => Response.json(CHAT_COMPLETION));
    // Admission refuses the route before any encoder sees the reference.
    const unreadable = (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.code === 'router.file_reference.incompatible_route');
    const router = createEngineClient({ fetch: server.fetch, credentials: { ...credentialsFor(chat!), ...credentialsFor(anthropicMessages!) } });
    await assert.rejects(router.chat({ model: chat!.model, messages: [{ role: 'user', content: [
      { type: 'text', text: 'Summarize it.' }, { type: 'file', source: { type: 'file_id', fileId: 'file_document', provider: 'anthropic' } },
    ] }] }), unreadable);
    await assert.rejects(router.respond({ model: anthropicMessages!.model, maxOutputTokens: 64, input: [{ type: 'message', role: 'user', content: [
      { type: 'input_file', source: { type: 'file_id', fileId: 'file-fixture', provider: 'openai' } },
    ] }] }), unreadable);
    // A Chat host's wire has no carrier for an image by file ID, even one its own provider holds.
    await assert.rejects(router.chat({ model: chat!.model, messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'file_id', fileId: 'file-fixture', provider: chat!.providerId } },
    ] }] }), unreadable);
    assert.equal(server.sent.length, 0);
  });
});
