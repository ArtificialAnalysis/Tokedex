// Custom native endpoints: models an application declares to its own Router
// (`customModels`), served beside the corpus's native authority, which none
// of them address. The gateway has no such option, so these are TypeScript-reference cases: the TypeScript SDK writes
// each golden, and Python and Rust must send the same upstream request and
// return the same projection. Converted from
// scripts/sdk-runtime/native-interfaces.test.mjs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { providerHostedDegradations, providerHostedProtocols, providerHostedTemplate } from '@tokedex/custom-models';
import { resolveAuthProfile } from '@tokedex/provider-runtime-assets/trusted-composition';
import { REPOSITORY_ROOT } from '../../../../sdk/src/parity.fixtures.js';
import { installedCatalogue, retainAuthorityClosure } from './authority.fixtures.js';
import type { DifferentialFamily } from './differential-cases.fixtures.js';
import { nativeFixture, nativeToolFixture } from './upstream.fixtures.js';

const contract = (): any => JSON.parse(readFileSync(join(REPOSITORY_ROOT, 'conformance/sdk-runtime/custom-endpoints.v1.json'), 'utf8'));
const customModel = (protocol: string): any => contract().cases.find((entry: any) => entry.customModel.protocol === protocol).customModel;
const answer = (protocol: string, streaming: boolean): any => contract().responses[protocol][streaming ? 'streamed' : 'buffered'];

/** Every case here: the TypeScript SDK's golden, embedded, with no provider keys but the custom endpoint's own. */
const sdkOnly = (protocol: string, entry: any): any => ({ reference: 'typescript', modes: ['embedded'], credentials: {}, router: { customModels: [customModel(protocol)] }, ...entry });

/**
 * The installed provider, with the fewest deployments, whose reviewed API on
 * this protocol can host a custom model and shares every loss named.
 */
function hostingProvider(protocol: string, losses: readonly string[], acceptsControls?: (efforts: readonly string[], parameters: readonly string[]) => boolean, exclude?: string): string {
  const { compiled: { deployments }, registries } = installedCatalogue();
  const providers = [...new Set<string>(deployments.map((deployment: any) => deployment.providerId))].filter((providerId) => {
    if (providerId === exclude || !providerHostedProtocols(deployments, providerId).includes(protocol as never)) return false;
    const template = providerHostedTemplate(deployments, providerId, protocol as never);
    if (template.deployment.slots !== undefined) return false;
    // These cases exercise x-api-key. The bearer cases share the hosted Messages fixture.
    if (protocol === 'anthropic.messages' && resolveAuthProfile(template.operation).type !== 'api-key') return false;
    const shared = providerHostedDegradations(deployments, template)
      .map((decision) => `${decision.clientDialectId} ${decision.degradationId}`);
    if (!losses.every((loss) => shared.includes(loss))) return false;
    if (acceptsControls === undefined) return true;
    const ref = template.deployment.adapterManifestRef;
    const manifest = registries.adapter.manifests.find((entry: any) => entry.adapterId === ref.adapterId && entry.adapterVersion === ref.adapterVersion);
    const operation = manifest?.operations.find((entry: any) => entry.operationId === template.operation.operationId);
    const parameters = (operation?.behaviorCeiling ?? []).flatMap((binding: any) => binding.parameterBindings);
    const efforts = parameters
      .filter((parameter: any) => parameter.parameterId === 'reasoning.effort')
      .flatMap((parameter: any) => registries.behaviorContract.parameterDomains.find((domain: any) => domain.parameterDomainId === parameter.parameterDomainId)?.domain.values ?? []);
    return acceptsControls(efforts, parameters.map((parameter: any) => parameter.parameterId));
  });
  const size = (providerId: string) => deployments.filter((deployment: any) => deployment.providerId === providerId).length;
  providers.sort((left, right) => size(left) - size(right) || left.localeCompare(right));
  if (providers[0] === undefined) throw new Error(`no installed ${protocol} provider shares ${losses.join(', ')}`);
  return providers[0];
}

/** The installed provider, with the fewest deployments, whose custom tool translations shared on Chat Completions, reviewed behaviors, and each reviewed model's own Chat Completions approval, `matches` accepts. */
function customToolProvider(protocol: string, matches: (translated: boolean, behaviors: readonly string[], approvals: readonly ('default' | 'explicit' | 'none')[]) => boolean): string {
  const { compiled: { deployments } } = installedCatalogue();
  const serving = (providerId: string): any[] => deployments.filter((deployment: any) => deployment.providerId === providerId);
  const providers = [...new Set<string>(deployments.map((deployment: any) => deployment.providerId))].filter((providerId) => {
    if (!providerHostedProtocols(deployments, providerId).includes(protocol as never) || serving(providerId).some(({ slots }) => slots !== undefined)) return false;
    const shared = providerHostedDegradations(deployments, providerHostedTemplate(deployments, providerId, protocol as never));
    return matches(shared.some((decision) => decision.clientDialectId === 'openai.chat-completions' && decision.degradationId.startsWith('custom-tool-as-string-function')),
      serving(providerId).flatMap(({ operations }) => operations.flatMap((operation: any) => operation.effectiveBehaviorBindings.map((binding: any) => binding.behaviorContractId))),
      serving(providerId).flatMap(({ operations }) => operations.filter((operation: any) => operation.providerDialectId === protocol).map((operation: any) => {
        const approval = operation.fidelityAdmission.degradationDecisions.find((decision: any) => decision.clientDialectId === 'openai.chat-completions' && decision.when.semanticFeatureId === 'operational.custom-tool');
        return approval === undefined ? 'none' : approval.defaultEligible === false ? 'explicit' : 'default';
      })));
  }).sort((left, right) => serving(left).length - serving(right).length || left.localeCompare(right));
  if (providers[0] === undefined) throw new Error(`no installed ${protocol} provider has the custom tool support asked for`);
  return providers[0];
}

/** Every Group serving a deployment of these providers, so each language reads the same provider APIs. */
function providersAuthority(providerIds: readonly string[]): any {
  const source = installedCatalogue().compiled;
  const deploymentIds = new Set(source.deployments.filter((deployment: any) => providerIds.includes(deployment.providerId)).map((deployment: any) => deployment.deploymentId));
  return retainAuthorityClosure(source, source.deploymentGroups.filter((group: any) => group.deploymentIds.some((id: string) => deploymentIds.has(id))).map((group: any) => group.groupId));
}

const PROVIDER_CHAT = 'fixture-provider-chat';
const PROVIDER_MESSAGES = 'fixture-provider-messages';
const PROVIDER_UPSTREAM = 'fixture-unlisted-upstream';

export const NATIVE_INTERFACE_FAMILIES: readonly DifferentialFamily[] = [
  {
    // A model a catalogue provider serves that the catalogue does not list, called on every client API.
    family: 'custom-provider-translation', modes: ['embedded'], test: 'a custom model from a provider answers every client API through its own across all three languages',
    build: () => {
      const chatProvider = hostingProvider('openai.chat-completions', ['anthropic.messages drop-request-metadata', 'openai.responses drop-unbound-reasoning-effort'], (values) => values.length === 0);
      const messagesProvider = hostingProvider('anthropic.messages', []);
      const customModels = [
        { model: PROVIDER_CHAT, provider: chatProvider, upstreamModel: PROVIDER_UPSTREAM, protocol: 'openai.chat-completions' },
        { model: PROVIDER_MESSAGES, provider: messagesProvider, upstreamModel: PROVIDER_UPSTREAM, protocol: 'anthropic.messages', messages: { maxOutputTokens: 127 } },
      ];
      const hosted = (entry: any): any => ({ reference: 'typescript', modes: ['embedded'], router: { customModels }, ...entry });
      const chat = (streaming: boolean) => answer('openai.chat-completions', streaming);
      const messages = { model: PROVIDER_CHAT, messages: [{ role: 'user', content: 'hello' }], max_tokens: 64 };
      const responses = { model: PROVIDER_CHAT, input: 'hello', store: false, max_output_tokens: 64 };
      const cases = [false, true].flatMap((streaming) => {
        const delivery = streaming ? 'stream' : 'create';
        return [
          hosted({ name: `messages to chat ${delivery}`, operation: `messages.${delivery}`, input: messages, fixtures: [chat(streaming)], accepted: true, calls: 1 }),
          hosted({ name: `messages to chat with metadata ${delivery}`, operation: `messages.${delivery}`, input: { ...messages, metadata: { user_id: 'fixture-user' } },
            fixtures: [chat(streaming)], accepted: true, calls: 1 }),
          hosted({ name: `messages to chat with metadata strict ${delivery}`, operation: `messages.${delivery}`, input: { ...messages, metadata: { user_id: 'fixture-user' } },
            nativeHeaders: { 'x-tokedex-fidelity-policy': 'strict' }, fixtures: [], accepted: false, calls: 0 }),
          hosted({ name: `responses to chat ${delivery}`, operation: `responses.${delivery}`, input: responses, fixtures: [chat(streaming)], accepted: true, calls: 1 }),
          hosted({ name: `responses to chat with reasoning effort ${delivery}`, operation: `responses.${delivery}`, input: { ...responses, reasoning: { effort: 'low' } },
            fixtures: [chat(streaming)], accepted: true, calls: 1 }),
          hosted({ name: `chat to messages ${delivery}`, operation: `chat.completions.${delivery}`,
            input: { model: PROVIDER_MESSAGES, messages: [{ role: 'user', content: 'hello' }], ...(streaming ? { stream_options: { include_usage: true } } : {}) },
            fixtures: [answer('anthropic.messages', streaming)], accepted: true, calls: 1 }),
        ];
      });
      cases.push(hosted({ name: 'responses summary to chat strict', operation: 'responses.create',
        input: { ...responses, reasoning: { summary: 'detailed' } }, nativeHeaders: { 'x-tokedex-fidelity-policy': 'strict' },
        fixtures: [], accepted: false, calls: 0 }));
      return { authority: providersAuthority([chatProvider, messagesProvider]), cases };
    },
  },
  {
    // An unlisted model carries a custom tool when its provider's API takes one, or every reviewed model there is approved to translate it.
    family: 'custom-provider-custom-tools', modes: ['embedded'], test: 'a custom model from a provider carries custom tools as its reviewed models do across all three languages',
    build: () => {
      const hosts = ([['openai.chat-completions', ''], ['openai.responses', ''], ['anthropic.messages', '-explicit'], ['google.generate-content', '']] as const)
        .map(([protocol, optIn]) => ({ protocol, model: `fixture-provider-${protocol.replace('.', '-')}`, provider: hostingProvider(protocol,
          [`openai.chat-completions custom-tool-as-string-function${optIn}`, 'openai.responses custom-tool-as-string-function']) }));
      const native = { protocol: 'openai.responses', model: 'fixture-provider-native',
        provider: customToolProvider('openai.responses', (translated, behaviors) => !translated && behaviors.includes('behavior.openai.responses.custom-roundtrip.v1')) };
      // One reviewed model there is not approved to translate custom tools on Chat Completions.
      const unshared = { protocol: 'openai.chat-completions', model: 'fixture-provider-unshared', provider: customToolProvider('openai.chat-completions', (translated) => !translated) };
      // Not a Messages host: Python and Rust skip its custom tool cases for the cache marker, which would leave this rule untested there.
      const mixed = { protocol: 'openai.chat-completions', model: 'fixture-provider-mixed',
        provider: customToolProvider('openai.chat-completions', (_translated, _behaviors, approvals) => ['default', 'explicit'].every((form) => approvals.includes(form as never)) && !approvals.includes('none')) };
      const declared = ({ protocol, model, provider }: { protocol: string; model: string; provider: string }) => ({ model, provider, upstreamModel: PROVIDER_UPSTREAM, protocol,
        ...(protocol === 'anthropic.messages' ? { messages: { maxOutputTokens: 127 } } : {}) });
      const customModels = [...hosts, native, unshared].map(declared);
      const nativeCall = { ...nativeFixture({ dialect: 'openai.responses', upstreamModelId: PROVIDER_UPSTREAM }, false) };
      nativeCall.json = { ...nativeCall.json, output: [{ type: 'custom_tool_call', id: 'ctc_fixture', call_id: 'call_fixture', name: 'lookup', input: 'text', status: 'completed' }] };
      const cases = [...hosts, native].flatMap(({ protocol, model }) => [
        { client: 'chat', operation: 'chat.completions.create', input: { model, messages: [{ role: 'user', content: 'hello' }], tools: [{ type: 'custom', custom: { name: 'lookup' } }] } },
        { client: 'responses', operation: 'responses.create', input: { model, input: 'hello', store: false, tools: [{ type: 'custom', name: 'lookup' }] } },
        // Only the original function can carry the automatic cache marker.
        ...(protocol === 'anthropic.messages' ? [{
          client: 'mixed chat', operation: 'chat.completions.create',
          input: { model, messages: [{ role: 'user', content: 'hello' }], tools: [
            { type: 'function', function: { name: 'other', parameters: { type: 'object', properties: {} } } },
            { type: 'custom', custom: { name: 'lookup' } },
          ] },
        }] : []),
      ].flatMap(({ client, operation, input }) => [...(protocol === 'openai.responses' ? [undefined] : []), 'best_effort', 'strict'].map((fidelity): any => {
        const accepted = fidelity !== 'strict' || model === native.model;
        return { reference: 'typescript', modes: ['embedded'], router: { customModels }, name: `${client} to ${model === native.model ? 'native responses' : protocol} ${fidelity ?? 'no policy'}`, operation, input,
          ...(fidelity === undefined ? {} : { nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } }), accepted, calls: accepted ? 1 : 0,
          fixtures: model === native.model ? [nativeCall] : accepted ? [nativeToolFixture({ dialect: protocol, upstreamModelId: PROVIDER_UPSTREAM }, false, JSON.stringify({ input: 'text' }))] : [] };
      })));
      cases.push({ reference: 'typescript', modes: ['embedded'], router: { customModels }, name: 'chat to a provider that does not share them best_effort', operation: 'chat.completions.create',
        input: { model: unshared.model, messages: [{ role: 'user', content: 'hello' }], tools: [{ type: 'custom', custom: { name: 'lookup' } }] },
        nativeHeaders: { 'x-tokedex-fidelity-policy': 'best_effort' }, accepted: false, calls: 0, fixtures: [] });
      const question = { role: 'user', content: 'hello' };
      const history = [question, { role: 'assistant', content: null, tool_calls: [{ id: 'call_fixture', type: 'custom', custom: { name: 'lookup', input: 'text' } }] },
        { role: 'tool', tool_call_id: 'call_fixture', content: 'found' }, { role: 'user', content: 'again' }];
      const tools = [{ type: 'custom', custom: { name: 'lookup' } }];
      for (const [turn, input] of [['', { messages: [question], tools }], ['follow-up ', { messages: history, tools }], ['follow-up without the tool ', { messages: history }]] as const) {
        cases.push(...[undefined, 'best_effort', 'strict'].map((fidelity): any => {
          const accepted = fidelity !== 'strict';
          const cell = { dialect: mixed.protocol, upstreamModelId: PROVIDER_UPSTREAM };
          return { reference: 'typescript', modes: ['embedded'], router: { customModels: [declared(mixed)] }, name: `chat to a provider that mixes default and explicit approval ${turn}${fidelity ?? 'no policy'}`, operation: 'chat.completions.create',
            input: { model: mixed.model, ...input }, ...(fidelity === undefined ? {} : { nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } }), accepted, calls: accepted ? 1 : 0,
            fixtures: !accepted ? [] : ['tools' in input ? nativeToolFixture(cell, false, JSON.stringify({ input: 'text' })) : nativeFixture(cell, false)] };
        }));
      }
      return { authority: providersAuthority([...hosts, native, unshared, mixed].map(({ provider }) => provider)), cases };
    },
  },
  {
    family: 'unlisted-provider-effort', modes: ['embedded'], test: 'hosted models forward exact reasoning effort across all three SDKs',
    build: () => {
      const chatProtocol = 'openai.chat-completions';
      const messagesProtocol = 'anthropic.messages';
      const responsesProtocol = 'openai.responses';
      const chatProvider = hostingProvider(chatProtocol, [], (values) => values.includes('low') && values.includes('high') && !values.includes('none') && !values.includes('max'));
      const messagesProvider = hostingProvider(messagesProtocol, [], (values) => values.includes('low') && values.includes('none') && !values.includes('minimal'));
      const responsesProvider = hostingProvider(responsesProtocol, [], (values) => values.includes('low'));
      const responsesModel = 'fixture-provider-responses';
      const customModels = [
        { model: PROVIDER_CHAT, provider: chatProvider, upstreamModel: PROVIDER_UPSTREAM, protocol: chatProtocol },
        { model: PROVIDER_MESSAGES, provider: messagesProvider, upstreamModel: PROVIDER_UPSTREAM, protocol: messagesProtocol, messages: { maxOutputTokens: 127 } },
        { model: responsesModel, provider: responsesProvider, upstreamModel: PROVIDER_UPSTREAM, protocol: responsesProtocol },
      ];
      const hosted = (entry: any): any => ({ reference: 'typescript', modes: ['embedded'], router: { customModels }, ...entry });
      const messages = [{ role: 'user', content: 'hello' }];
      const chat = { model: PROVIDER_CHAT, messages };
      const fromResponses = { model: PROVIDER_CHAT, input: 'hello', store: false, max_output_tokens: 64 };
      const fromMessages = { model: PROVIDER_MESSAGES, messages, max_tokens: 64 };
      const cases = [false, true].flatMap((streaming) => {
        const delivery = streaming ? 'stream' : 'create';
        const chatInput = { ...chat, ...(streaming ? { stream_options: { include_usage: true } } : {}) };
        return [
          hosted({ name: `chat to chat with effort ${delivery}`, operation: `chat.completions.${delivery}`,
            input: { ...chatInput, reasoning_effort: 'high' }, upstreamBody: { reasoning_effort: 'high' },
            fixtures: [answer(chatProtocol, streaming)], accepted: true, calls: 1 }),
          hosted({ name: `responses to chat with effort ${delivery}`, operation: `responses.${delivery}`,
            input: { ...fromResponses, reasoning: { effort: 'low' } }, upstreamBody: { reasoning_effort: 'low' },
            fixtures: [answer(chatProtocol, streaming)], accepted: true, calls: 1 }),
          hosted({ name: `messages to chat with effort ${delivery}`, operation: `messages.${delivery}`,
            input: { ...fromMessages, model: PROVIDER_CHAT, output_config: { effort: 'low' } }, upstreamBody: { reasoning_effort: 'low' },
            fixtures: [answer(chatProtocol, streaming)], accepted: true, calls: 1 }),
          hosted({ name: `messages to messages with adaptive effort ${delivery}`, operation: `messages.${delivery}`,
            input: { ...fromMessages, thinking: { type: 'adaptive' }, output_config: { effort: 'low' } },
            upstreamBody: { thinking: { type: 'adaptive' }, output_config: { effort: 'low' } },
            fixtures: [answer(messagesProtocol, streaming)], accepted: true, calls: 1 }),
          hosted({ name: `chat to responses with effort ${delivery}`, operation: `chat.completions.${delivery}`,
            input: { ...chatInput, model: responsesModel, reasoning_effort: 'low' }, upstreamBody: { reasoning: { effort: 'low' } },
            fixtures: [answer(responsesProtocol, streaming)], accepted: true, calls: 1 }),
        ];
      });
      return { authority: providersAuthority([chatProvider, messagesProvider, responsesProvider]), cases: [
        ...cases,
        hosted({ name: 'chat to chat without effort', operation: 'chat.completions.create',
          input: chat, fixtures: [answer(chatProtocol, false)], accepted: true, calls: 1 }),
        hosted({ name: 'messages to messages with effort off', operation: 'messages.create',
          input: { ...fromMessages, thinking: { type: 'disabled' } }, upstreamBody: { thinking: { type: 'disabled' } },
          fixtures: [answer(messagesProtocol, false)], accepted: true, calls: 1 }),
        ...['none', 'max'].map((effort) => hosted({ name: `chat to chat with unavailable effort ${effort}`, operation: 'chat.completions.create',
          input: { ...chat, reasoning_effort: effort }, nativeHeaders: { 'x-tokedex-fidelity-policy': 'best_effort' }, fixtures: [], accepted: false, calls: 0 })),
        hosted({ name: 'provider rejects a forwarded effort', operation: 'chat.completions.create',
          input: { ...chat, reasoning_effort: 'low' }, upstreamBody: { reasoning_effort: 'low' },
          fixtures: [{ status: 400, json: { error: { message: 'Unsupported effort', type: 'invalid_request_error' } } }],
          accepted: false, calls: 1 }),
      ] };
    },
  },
  {
    family: 'unlisted-provider-reasoning-controls', modes: ['embedded'], test: 'hosted models preserve exact native reasoning controls across all three SDKs',
    build: () => {
      const responsesProtocol = 'openai.responses';
      const messagesProtocol = 'anthropic.messages';
      const geminiProtocol = 'google.generate-content';
      const responsesProvider = hostingProvider(responsesProtocol, [], (_effort, parameters) =>
        ['reasoning.summary', 'reasoning.context'].every((parameter) => parameters.includes(parameter)));
      const messagesProvider = hostingProvider(messagesProtocol, [], (_effort, parameters) =>
        ['reasoning.mode', 'reasoning.thinking-budget-tokens'].every((parameter) => parameters.includes(parameter)));
      const geminiProvider = hostingProvider(geminiProtocol, [], (_effort, parameters) =>
        ['reasoning.thinking-budget-tokens', 'reasoning.include-thoughts'].every((parameter) => parameters.includes(parameter)));
      const responsesModel = 'fixture-provider-responses';
      const geminiModel = 'fixture-provider-gemini';
      const customModels = [
        { model: responsesModel, provider: responsesProvider, upstreamModel: PROVIDER_UPSTREAM, protocol: responsesProtocol },
        { model: PROVIDER_MESSAGES, provider: messagesProvider, upstreamModel: PROVIDER_UPSTREAM, protocol: messagesProtocol, messages: { maxOutputTokens: 4096 } },
        { model: geminiModel, provider: geminiProvider, upstreamModel: PROVIDER_UPSTREAM, protocol: geminiProtocol },
      ];
      const hosted = (entry: any): any => ({ reference: 'typescript', modes: ['embedded'], router: { customModels },
        nativeHeaders: { 'x-tokedex-fidelity-policy': 'strict' }, accepted: true, calls: 1, ...entry });
      const responses = { model: responsesModel, input: 'hello', store: false, max_output_tokens: 64 };
      const messages = { model: PROVIDER_MESSAGES, messages: [{ role: 'user', content: 'hello' }], max_tokens: 4096 };
      const gemini = { model: geminiModel, contents: [{ role: 'user', parts: [{ text: 'hello' }] }] };
      const reasoning = { summary: 'detailed', context: 'current_turn' };
      const manual = { thinking: { type: 'enabled', budget_tokens: 2048 } };
      const adaptive = { thinking: { type: 'adaptive' } };
      const geminiReply = (streamed: boolean) => nativeFixture({ dialect: geminiProtocol, upstreamModelId: PROVIDER_UPSTREAM }, streamed);
      return { authority: providersAuthority([responsesProvider, messagesProvider, geminiProvider]), cases: [
        hosted({ name: 'responses summary and context without an effort', operation: 'responses.stream',
          input: { ...responses, reasoning }, upstreamBody: { reasoning }, fixtures: [answer(responsesProtocol, true)] }),
        hosted({ name: 'responses rejects an unknown field beside an admitted reasoning control', operation: 'responses.create',
          input: { ...responses, reasoning: { effort: 'low', fixture_extra: true } }, fixtures: [], accepted: false, calls: 0 }),
        hosted({ name: 'messages manual thinking budget', operation: 'messages.create',
          input: { ...messages, ...manual }, upstreamBody: manual, fixtures: [answer(messagesProtocol, false)] }),
        hosted({ name: 'responses manual thinking budget translates to messages', operation: 'responses.create',
          input: { ...responses, model: PROVIDER_MESSAGES, max_output_tokens: messages.max_tokens,
            reasoning: { mode: 'manual', budget_tokens: manual.thinking.budget_tokens } },
          upstreamBody: manual, fixtures: [answer(messagesProtocol, false)] }),
        hosted({ name: 'messages adaptive thinking without an effort', operation: 'messages.create',
          input: { ...messages, ...adaptive }, upstreamBody: adaptive, fixtures: [answer(messagesProtocol, false)] }),
        ...([
          ['thinking budget with thoughts disabled', { thinkingBudget: 2048, includeThoughts: false }, true],
          ['include thoughts without a budget', { includeThoughts: true }, false],
        ] as const).map(([name, thinkingConfig, streamed]) => {
          const generationConfig = { thinkingConfig };
          return hosted({ name: `Gemini ${name}`, operation: `generate_content.${streamed ? 'stream' : 'create'}`,
            input: { ...gemini, generationConfig }, upstreamBody: { generationConfig }, fixtures: [geminiReply(streamed)] });
        }),
      ] };
    },
  },
  {
    family: 'shared-custom-provider-route', modes: ['embedded'], test: 'one embedded custom id routes across different provider APIs in all three SDKs',
    build: () => {
      const chatProtocol = 'openai.chat-completions';
      const messagesProtocol = 'anthropic.messages';
      const chatProvider = hostingProvider(chatProtocol, ['anthropic.messages drop-request-metadata']);
      const messagesProvider = hostingProvider(messagesProtocol, [], undefined, chatProvider);
      const model = 'fixture-shared-hosted';
      const chat = { model, provider: chatProvider, protocol: chatProtocol, upstreamModel: 'fixture-shared-chat' };
      const messages = { model, provider: messagesProvider, protocol: messagesProtocol, upstreamModel: 'fixture-shared-messages', messages: { maxOutputTokens: 127 } };
      const priced = [{ ...chat, price: { input: '0.1', output: '0.2' } }, { ...messages, price: { input: '0.2', output: '0.4' } }];
      const input = { model, messages: [{ role: 'user', content: 'hello' }], max_tokens: 64 };
      const withMetadata = { ...input, metadata: { user_id: 'fixture-user' } };
      const chatReply = answer(chatProtocol, false);
      const messagesReply = answer(messagesProtocol, false);
      const hosted = (name: string, fixtures: any[], extra: any = {}): any => ({ name, reference: 'typescript', modes: ['embedded'],
        router: { customModels: priced }, operation: 'messages.create', input, fixtures, accepted: true, calls: fixtures.length, ...extra });
      const cheapTie = { input: '0.2', output: '0.3' };
      const expensiveTie = { input: '0.1', output: '0.6' };
      const chatFirst = chatProvider < messagesProvider;
      return { authority: providersAuthority([chatProvider, messagesProvider]), cases: [
        hosted('defaults to the lower priced provider', [chatReply]),
        hosted('puts the free provider before the unpriced member', [messagesReply], {
          router: { customModels: [chat, { ...messages, price: { free: true } }] },
        }),
        hosted('breaks an exact price tie by provider id', [chatFirst ? chatReply : messagesReply], {
          router: { customModels: [
            { ...chat, price: chatFirst ? cheapTie : expensiveTie },
            { ...messages, price: chatFirst ? expensiveTie : cheapTie },
          ] },
        }),
        hosted('uses an explicit provider order', [messagesReply], { nativeHeaders: { 'x-tokedex-provider-order': messagesProvider } }),
        hosted('honours a provider pin', [messagesReply], { nativeHeaders: { 'x-tokedex-provider': messagesProvider } }),
        hosted('reports the selected member loss in best effort', [chatReply], {
          input: withMetadata, nativeHeaders: { 'x-tokedex-fidelity-policy': 'best_effort' },
        }),
        hosted('skips a lossy candidate in strict mode', [messagesReply], {
          input: withMetadata, nativeHeaders: { 'x-tokedex-fidelity-policy': 'strict' },
        }),
        hosted('fails over from a rate limited member', [{ status: 429, json: { error: { message: 'fixture rate limit' } } }, messagesReply]),
      ] };
    },
  },
  {
    family: 'custom-interfaces', modes: ['embedded'], test: 'custom native SDK interfaces preserve wire projections across all three languages',
    build: (data) => ({
      authority: data.authority,
      cases: (['responses', 'messages', 'chat.completions'] as const).flatMap((resource) => {
        const protocol = { responses: 'openai.responses', messages: 'anthropic.messages', 'chat.completions': 'openai.chat-completions' }[resource];
        const model = customModel(protocol).model;
        return [false, true].map((streaming) => sdkOnly(protocol, {
          name: `${resource} ${streaming ? 'stream' : 'create'}`, operation: `${resource}.${streaming ? 'stream' : 'create'}`,
          input: resource === 'responses'
            ? { model, input: 'hello', store: false, max_output_tokens: 64 }
            : { model, messages: [{ role: 'user', content: 'hello' }],
              ...(resource === 'messages' ? { max_tokens: 64 } : { max_completion_tokens: 64, ...(streaming ? { stream_options: { include_usage: true } } : {}) }) },
          fixtures: [answer(protocol, streaming)], accepted: true, calls: 1,
        }));
      }),
    }),
  },
  {
    family: 'custom-server-reasoning-controls', modes: ['embedded'], test: 'server URL models forward native reasoning controls across all three SDKs',
    build: (data) => {
      const chatProtocol = 'openai.chat-completions';
      const responsesProtocol = 'openai.responses';
      const messagesProtocol = 'anthropic.messages';
      const text = [{ role: 'user', content: 'hello' }];
      const chat = { model: customModel(chatProtocol).model, messages: text };
      const responses = { model: customModel(responsesProtocol).model, input: 'hello', store: false, max_output_tokens: 64 };
      const messagesModel = customModel(messagesProtocol);
      const messages = { model: messagesModel.model, messages: text, max_tokens: 4096 };
      const messagesRouter = { customModels: [{ ...messagesModel, messages: { ...messagesModel.messages, maxOutputTokens: messages.max_tokens } }] };
      const namedEffort = { reasoning_effort: 'high' };
      const reasoning = { effort: 'medium', summary: 'detailed', context: 'current_turn' };
      return { authority: data.authority, cases: [
        sdkOnly(chatProtocol, { name: 'chat named effort', operation: 'chat.completions.create',
          input: { ...chat, ...namedEffort }, upstreamBody: namedEffort, fixtures: [answer(chatProtocol, false)], accepted: true, calls: 1 }),
        sdkOnly(responsesProtocol, { name: 'responses effort summary and context', operation: 'responses.create',
          input: { ...responses, reasoning }, upstreamBody: { reasoning }, fixtures: [answer(responsesProtocol, false)], accepted: true, calls: 1 }),
        sdkOnly(responsesProtocol, { name: 'responses rejects an unknown field beside an admitted reasoning control', operation: 'responses.create',
          input: { ...responses, reasoning: { effort: 'low', fixture_extra: true } }, fixtures: [], accepted: false, calls: 0 }),
        sdkOnly(responsesProtocol, { name: 'responses serves a null summary beside an admitted effort', operation: 'responses.create',
          input: { ...responses, reasoning: { effort: 'low', summary: null } }, upstreamBody: { reasoning: { effort: 'low' } }, fixtures: [answer(responsesProtocol, false)], accepted: true, calls: 1 }),
        ...([
          ['named effort', { output_config: { effort: 'high' } }, false],
          ['manual thinking budget', { thinking: { type: 'enabled', budget_tokens: 2048 } }, false],
          ['adaptive thinking without an effort', { thinking: { type: 'adaptive' } }, true],
          ['thinking disabled', { thinking: { type: 'disabled' } }, false],
        ] as const).map(([name, controls, streamed]) => sdkOnly(messagesProtocol, { name: `messages ${name}`, router: messagesRouter,
          operation: `messages.${streamed ? 'stream' : 'create'}`,
          input: { ...messages, ...controls }, upstreamBody: controls, fixtures: [answer(messagesProtocol, streamed)], accepted: true, calls: 1 })),
      ] };
    },
  },
  {
    // A host may send Chat reasoning as both aliases: equal copies are one item, different ones are refused.
    family: 'custom-chat-reasoning-aliases', modes: ['embedded'], test: 'custom Chat reads reasoning aliases exactly across all three languages',
    build: (data) => {
      const protocol = 'openai.chat-completions';
      const model = customModel(protocol).model;
      const buffered = (reasoning: string, reasoningContent: string): any => {
        const json = structuredClone(answer(protocol, false).json);
        Object.assign(json.choices[0].message, { reasoning, reasoning_content: reasoningContent });
        return { json };
      };
      const streamed = (reasoning: string, reasoningContent: string): any => {
        const delta = JSON.stringify({ id: 'upstream-fixture', created: 1, model: 'fixture-upstream', object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', reasoning, reasoning_content: reasoningContent }, finish_reason: null }] });
        return { text: `data: ${delta}\n\n${answer(protocol, true).text}` };
      };
      const variants = [
        { name: 'equal', reasoning: 'Think first.', reasoningContent: 'Think first.', accepted: true },
        { name: 'conflicting', reasoning: 'Think first.', reasoningContent: 'Think twice.', accepted: false },
      ];
      return {
        authority: data.authority,
        cases: variants.flatMap((variant) => [false, true].map((streaming) => sdkOnly(protocol, {
          name: `${variant.name} ${streaming ? 'stream' : 'create'}`, operation: `chat.completions.${streaming ? 'stream' : 'create'}`,
          input: { model, messages: [{ role: 'user', content: 'hello' }], max_completion_tokens: 64, ...(streaming ? { stream_options: { include_usage: true } } : {}) },
          fixtures: [(streaming ? streamed : buffered)(variant.reasoning, variant.reasoningContent)], accepted: variant.accepted, calls: 1,
        }))),
      };
    },
  },
  {
    // No custom Chat model has reviewed authority for a forced choice, so it is refused at any policy; an automatic one is sent.
    family: 'custom-forced-tool-choice', modes: ['embedded'], test: 'custom Chat models refuse a forced tool choice before any upstream dispatch across all three SDKs',
    build: () => {
      const protocol = 'openai.chat-completions';
      const provider = hostingProvider(protocol, []);
      const server = customModel(protocol);
      const customModels = [server, { model: PROVIDER_CHAT, provider, upstreamModel: PROVIDER_UPSTREAM, protocol }];
      const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }];
      const choices: Record<string, unknown> = { automatic: 'auto', named: { type: 'function', function: { name: 'lookup' } }, required: 'required' };
      const cases = [['server URL', server.model], ['provider-hosted', PROVIDER_CHAT]].flatMap(([label, model]) => [false, true].flatMap((streaming) =>
        Object.entries(choices).flatMap(([name, choice]) => ['strict', 'best_effort'].map((fidelity) => {
          const accepted = name === 'automatic';
          const delivery = streaming ? 'stream' : 'create';
          return {
            reference: 'typescript', modes: ['embedded'], router: { customModels },
            name: `${label} ${name} choice ${fidelity} ${delivery}`, operation: `chat.completions.${delivery}`,
            input: { model, messages: [{ role: 'user', content: 'Call lookup.' }], tools, tool_choice: choice, ...(streaming ? { stream_options: { include_usage: true } } : {}) },
            fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity },
            fixtures: accepted ? [answer(protocol, streaming)] : [], accepted, calls: accepted ? 1 : 0, ...(accepted ? {} : { issuePath: '$.toolChoice' }),
          };
        }))));
      return { authority: providersAuthority([provider]), cases };
    },
  },
  {
    family: 'custom-messages-admission', modes: ['embedded'], test: 'native Messages rejects unreviewed nested fields before any upstream dispatch',
    build: (data) => {
      const protocol = 'anthropic.messages';
      const base = { model: customModel(protocol).model, messages: [{ role: 'user', content: 'hello' }], max_tokens: 64 };
      const variants: Record<string, any> = {
        message: { messages: [{ ...base.messages[0], fixture_extra: 1 }] },
        content: { messages: [{ role: 'user', content: [{ type: 'text', text: 'hello', fixture_extra: 1 }] }] },
        tool: { tools: [{ name: 'lookup', input_schema: { type: 'object' }, fixture_extra: 1 }] },
        choice: { tool_choice: { type: 'auto', fixture_extra: 1 } },
        format: { output_config: { fixture_extra: 1 } },
        thinking: { thinking: { type: 'disabled', budget_tokens: 1 } },
        metadata: { metadata: { fixture_extra: 1 } },
        user: { metadata: { user_id: 1 } },
      };
      return {
        authority: data.authority,
        cases: Object.entries(variants).map(([name, extra]) => sdkOnly(protocol, {
          name, operation: 'messages.create', input: { ...base, ...extra }, fixtures: [answer(protocol, false)], accepted: false, calls: 0,
        })),
      };
    },
  },
  {
    family: 'custom-responses-reasoning', modes: ['embedded'], test: 'a null Responses reasoning field asks nothing of a custom model',
    build: (data) => {
      const protocol = 'openai.responses';
      return {
        authority: data.authority,
        cases: ['effort', 'summary'].map((field) => sdkOnly(protocol, {
          name: `reasoning ${field} null`, operation: 'responses.create',
          input: { model: customModel(protocol).model, input: 'hello', store: false, reasoning: { [field]: null } },
          fixtures: [answer(protocol, false)], accepted: true, calls: 1,
        })),
      };
    },
  },
  {
    family: 'custom-messages-headers', modes: ['embedded'], test: 'native Messages headers follow gateway admission without overriding provider transport',
    build: (data) => {
      const protocol = 'anthropic.messages';
      const variants = [
        { name: 'installed version', headers: { 'anthropic-version': '2023-06-01' }, accepted: true },
        { name: 'uninstalled version', headers: { 'anthropic-version': 'fixture-version' }, accepted: false },
        { name: 'custom beta refusal', headers: { 'anthropic-beta': 'fixture-beta-2026-01-01' }, accepted: false },
        { name: 'malformed beta', headers: { 'anthropic-beta': ',,,' }, accepted: false },
        { name: 'unrelated headers stay local', headers: { 'x-fixture-client': 'local-only', authorization: 'Bearer obvious-ingress-fixture' }, accepted: true },
      ];
      return {
        authority: data.authority,
        cases: [false, true].flatMap((streaming) => variants.map((variant) => sdkOnly(protocol, {
          name: `${streaming ? 'stream' : 'create'} ${variant.name}`, operation: `messages.${streaming ? 'stream' : 'create'}`,
          input: { model: customModel(protocol).model, messages: [{ role: 'user', content: 'hello' }], max_tokens: 64 },
          nativeHeaders: variant.headers, fixtures: [answer(protocol, streaming)], accepted: variant.accepted, calls: variant.accepted ? 1 : 0,
        }))),
      };
    },
  },
];
