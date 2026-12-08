// The individually authored gateway comparisons, each with the narrowed
// authority its Groups need. A `checkGateway` closure
// states what the reference itself must show; the SDK drivers then match the
// golden it wrote.
/* eslint-disable @typescript-eslint/no-explicit-any -- authorities and cases are plain JSON */
import assert from 'node:assert/strict';

import { promptCacheAffinity } from '@tokedex/core/provider-utils';

import { installedCatalogue, retainAuthorityClosure, servingAlone, withGroups, type Authority, type NativeData } from './authority.fixtures.js';
import { qualificationAuthority } from './catalogue.fixtures.js';
import type { ReferenceRun } from './gateway.fixtures.js';
import { PARITY_OWNER_KEY } from './gateway.fixtures.js';
import { nativeFixture, nativeToolFixture } from './upstream.fixtures.js';

/** A family with its own authority and cases; `checkGateway` closures run on the reference only. */
export interface DifferentialFamily {
  readonly family: string;
  readonly test: string;
  readonly modes: readonly ('embedded' | 'gateway-client')[];
  readonly build: (data: NativeData) => { readonly authority: Authority; readonly credentials?: Record<string, string>; readonly cases: readonly any[] };
}

const installed = (): any => installedCatalogue().compiled;
const deploymentsOf = (authority: Authority): Map<string, any> => new Map(authority.deployments.map((row: any) => [row.deploymentId, row]));

export const DIFFERENTIAL_FAMILIES: readonly DifferentialFamily[] = [
  {
    family: 'effort', modes: ['embedded', 'gateway-client'],
    test: 'Messages named tools preserve the Group effort on Chat hosts with a different default',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === 'anthropic.messages' && row.operation.providerDialectId === 'openai.chat-completions'
        && row.operation.defaultReasoningEffort && row.deploymentIds.length === 1
        && deployments.get(row.deploymentIds[0]).operations.some((operation: any) => operation.operationId === row.operation.operationId
          && operation.hostDefaultReasoningEffort && operation.hostDefaultReasoningEffort !== row.operation.defaultReasoningEffort));
      assert.ok(group, 'reviewed Messages-to-Chat Group with a different host default');
      const cell = { dialect: group.operation.providerDialectId, upstreamModelId: deployments.get(group.deploymentIds[0]).upstreamModelId };
      const input = { model: group.publicModelId, messages: [{ role: 'user', content: 'Call lookup.' }], max_tokens: 64,
        tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } }],
        tool_choice: { type: 'tool', name: 'lookup' } };
      return {
        authority: retainAuthorityClosure(source, [group.groupId]),
        cases: [false, true].map((streamed) => ({
          name: `named tool ${streamed ? 'stream' : 'create'}`, cell, operation: `messages.${streamed ? 'stream' : 'create'}`, input,
          accepted: true, fixtures: [nativeToolFixture(cell, streamed)],
          // The Group's own effort, not the host's default, reaches the Chat host.
          upstreamBody: { reasoning_effort: group.operation.defaultReasoningEffort },
        })),
      };
    },
  },
  {
    family: 'forced-choice-effort', modes: ['embedded', 'gateway-client'],
    test: 'a forced tool choice reaches a member that reasons only without one at best effort with effort none, and is refused there under strict',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const pin = 'pin-reasoning-effort-none-with-forced-tool-choice';
      const pins = (id: string) => deployments.get(id)?.operations.some((operation: any) => operation.operationId === 'chat.completions'
        && operation.fidelityAdmission.degradationDecisions.some((decision: any) => decision.degradationId === pin)) === true;
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === 'openai.chat-completions' && row.operation.providerDialectId === 'openai.chat-completions'
        && row.deploymentIds.some(pins));
      assert.ok(group, 'a reviewed Chat member that takes a forced tool choice only with effort none');
      const authority = retainAuthorityClosure(source, [group.groupId]);
      const member = authority.deployments.find((row: any) => pins(row.deploymentId));
      const cell = { dialect: group.operation.providerDialectId, upstreamModelId: member.upstreamModelId };
      const input = { model: group.publicModelId, messages: [{ role: 'user', content: 'Call lookup.' }], max_completion_tokens: 64, reasoning_effort: 'high',
        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } } }],
        tool_choice: 'required' };
      const pinned = (fidelity: string) => ({ fidelity, providers: [member.providerId],
        nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity, 'x-tokedex-provider': member.providerId } });
      return {
        authority,
        cases: [
          // Strict passes the member over: alone it refuses before any call, and beside its siblings one of them serves the effort as asked.
          { name: 'strict create on the member', cell, operation: 'chat.completions.create', input, ...pinned('strict'),
            accepted: false, calls: 0, fixtures: [] },
          { name: 'strict create on the Group', cell, operation: 'chat.completions.create', input, fidelity: 'strict',
            nativeHeaders: { 'x-tokedex-fidelity-policy': 'strict' }, accepted: true, fixtures: [nativeToolFixture(cell, false)],
            upstreamBody: { reasoning_effort: 'high', tool_choice: 'required' },
            checkGateway: ({ upstream }: ReferenceRun) => {
              assert.equal(upstream.length, 1);
              assert.ok(!upstream[0]!.url.startsWith(member.providerApiOrigin), `a sibling serves: ${upstream[0]!.url}`);
            } },
          ...[false, true].map((streamed) => ({
            name: `best effort ${streamed ? 'stream' : 'create'} on the member`, cell, operation: `chat.completions.${streamed ? 'stream' : 'create'}`,
            input, ...pinned('best_effort'),
            accepted: true, fixtures: [nativeToolFixture(cell, streamed)],
            // The forced choice is sent unchanged, with reasoning stated off.
            upstreamBody: { reasoning_effort: 'none', tool_choice: 'required' },
          })),
        ],
      };
    },
  },
  {
    family: 'refused-stop', modes: ['embedded', 'gateway-client'],
    test: 'Messages stop sequences reach a Chat member that refuses them at best effort without them, and are refused there under strict',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const omission = 'omit-refused-stop-sequences';
      // The route's own fact says the upstream refuses stop; the member's reviewed omission lets best effort leave them out.
      const omits = (id: string) => deployments.get(id)?.operations.some((operation: any) => operation.operationId === 'chat.completions'
        && operation.stopSequencesRefused === true
        && operation.fidelityAdmission.degradationDecisions.some((decision: any) => decision.degradationId === omission)) === true;
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === 'anthropic.messages' && row.operation.providerDialectId === 'openai.chat-completions'
        && row.deploymentIds.length === 1 && omits(row.deploymentIds[0]));
      assert.ok(group, 'a reviewed Messages-to-Chat Group whose member refuses stop sequences');
      const member = deployments.get(group.deploymentIds[0]);
      const cell = { dialect: group.operation.providerDialectId, upstreamModelId: member.upstreamModelId };
      const input = { model: group.publicModelId, messages: [{ role: 'user', content: 'Answer inside <block></block>.' }], max_tokens: 64,
        stop_sequences: ['</block>'] };
      const policy = (fidelity: string) => ({ fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } });
      return {
        authority: retainAuthorityClosure(source, [group.groupId]),
        cases: [
          // Strict refuses before any call: the member's upstream answers stop with an error.
          { name: 'strict create', cell, operation: 'messages.create', input, ...policy('strict'), accepted: false, calls: 0, fixtures: [] },
          ...[false, true].map((streamed) => ({
            name: `best effort ${streamed ? 'stream' : 'create'}`, cell, operation: `messages.${streamed ? 'stream' : 'create'}`,
            input, ...policy('best_effort'), accepted: true, fixtures: [nativeFixture(cell, streamed)],
            checkGateway: ({ upstream }: ReferenceRun) => {
              assert.equal(upstream.length, 1);
              assert.equal(Object.hasOwn(upstream[0]!.body as object, 'stop'), false, 'the stop sequences are left out');
            },
          })),
        ],
      };
    },
  },
  {
    family: 'stored-size', modes: ['embedded', 'gateway-client'],
    test: 'stored Responses use the same post-dispatch record size limit',
    build: ({ authority, cells }) => {
      const cell = cells.find((row: any) => row.name === 'messages' && row.clientDialect === 'openai.responses');
      return {
        authority,
        cases: [[1_498_000, true], [1_499_000, false]].map(([size, accepted]) => ({
          name: String(size), cell, operation: 'responses.create', input: { model: cell.model, store: true, input: { $repeat: 'a', count: size } },
          accepted, calls: 1, fixtures: [nativeFixture(cell, false)], ...(accepted ? {} : { errorStatus: 413 }),
        })),
      };
    },
  },
  {
    family: 'gemini-cache', modes: ['embedded', 'gateway-client'],
    test: 'Gemini prompt cache policy distinguishes explicit null retention from omission',
    build: () => {
      const source = installed();
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === 'openai.responses' && row.operation.providerDialectId === 'google.generate-content'
        && row.operation.fidelityAdmission.degradationDecisions.some((rule: any) => rule.when.canonicalPath === '$.promptCache'));
      assert.ok(group, 'a reviewed Gemini cache-hint degradation is installed');
      const authority = retainAuthorityClosure(source, [group.groupId]);
      const cell = { dialect: group.operation.providerDialectId, upstreamModelId: authority.deployments[0].upstreamModelId };
      return {
        authority,
        cases: ['strict', 'best_effort'].map((fidelity) => ({
          name: fidelity, cell, operation: 'responses.create',
          input: { model: group.publicModelId, input: 'Hello', store: false, prompt_cache_retention: null },
          fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity }, fixtures: [nativeFixture(cell, false)],
          accepted: fidelity === 'best_effort', ...(fidelity === 'strict' ? { errorStatus: 422, issuePath: '$.promptCache' } : {}),
        })),
      };
    },
  },
  ...(['fireworks', 'xai'] as const).map((provider): DifferentialFamily => ({
    family: `cache-affinity-${provider}`, modes: ['embedded', 'gateway-client'],
    test: 'Responses cache affinity matches the gateway on reviewed header and body carriers',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const header = provider === 'fireworks' ? 'x-session-affinity' : undefined;
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false && row.clientDialectId === 'openai.responses'
        && row.deploymentIds.length === 1 && deployments.get(row.deploymentIds[0])?.providerId === provider
        && row.operation.fidelityAdmission.degradationDecisions.some((rule: any) => rule.when.canonicalPath === '$.promptCache'));
      assert.ok(group, `installed Responses group with reviewed ${provider} cache affinity`);
      const deployment = deployments.get(group.deploymentIds[0]);
      const cell = { dialect: group.operation.providerDialectId, upstreamModelId: deployment.upstreamModelId };
      const variants: { streamed?: boolean; fidelity?: string; retention?: string; key?: string | null; maxTokens?: number }[] = [
        {}, { streamed: true }, { retention: '24h' }, { retention: '24h', fidelity: 'best_effort' },
        { key: null }, { key: null, fidelity: 'best_effort' },
        ...(provider === 'xai' ? [{ maxTokens: 256, fidelity: 'best_effort' }] : []),
      ];
      return {
        authority: retainAuthorityClosure(source, [group.groupId]),
        cases: variants.map(({ streamed = false, fidelity = 'strict', retention, key = '会話 fixture', maxTokens }) => {
          const accepted = fidelity === 'best_effort' || (!retention && (!header || key !== null));
          return {
            name: `${streamed ? 'stream' : 'create'} ${fidelity}${retention ? ` retention ${retention}` : ''} key ${key === null ? 'null' : 'set'}${maxTokens ? ` max ${maxTokens}` : ''}`,
            cell, operation: `responses.${streamed ? 'stream' : 'create'}`, fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity },
            input: { model: group.publicModelId, input: 'Hello', prompt_cache_key: key, ...(retention ? { prompt_cache_retention: retention } : {}),
              ...(maxTokens ? { max_output_tokens: maxTokens, store: false } : {}) },
            fixtures: [nativeFixture(cell, streamed)], accepted, calls: accepted ? 1 : 0,
            ...(accepted ? {} : { errorStatus: 422, issuePath: '$.promptCache' }),
            // The digest carries the caller's key under this principal's scope, on the provider's reviewed carrier only.
            checkGateway: async ({ upstream }: ReferenceRun) => {
              if (!accepted) return;
              const request = upstream[0]!;
              const body = request.body as Record<string, unknown>;
              const headers = request.headers instanceof Headers ? Object.fromEntries(request.headers) : request.headers;
              const digest = header ? headers[header] : body.prompt_cache_key;
              if (key === null) assert.equal(digest, undefined);
              else assert.equal(digest, await promptCacheAffinity(provider, String(body.model), PARITY_OWNER_KEY, key));
              assert.deepEqual(Object.keys(body).filter((name) => name.startsWith('prompt_cache')), header || key === null ? [] : ['prompt_cache_key']);
            },
          };
        }),
      };
    },
  })),
  {
    family: 'messages-policy', modes: ['embedded', 'gateway-client'],
    test: 'Messages deployments preserve native policy and keep translated instructions in history order',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const messages = 'anthropic.messages';
      const history = [
        { role: 'user', content: 'First' }, { role: 'assistant', content: 'Acknowledged' },
        { role: 'system', content: 'Keep it brief.' }, { role: 'user', content: 'Continue' },
      ];
      const toolHistory = [
        history[0], { role: 'assistant', content: [{ type: 'tool_use', id: 'lookup-1', name: 'lookup', input: {} }] }, history[2],
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'lookup-1', content: 'ok' }, { type: 'text', text: 'Continue' }] },
      ];
      const permitsHoist = (group: any) => group.operation.fidelityAdmission.degradationDecisions
        .some((rule: any) => rule.resultContract.reportCode === 'provider.degradation.anthropic.non_leading_instruction_hoisted');
      // The Anthropic API's deployment of a Group, served alone: a Group may also span other Claude hosts.
      const anthropicMember = (row: any) => row.deploymentIds.map((id: string) => deployments.get(id)).find((deployment: any) => deployment?.providerId === 'anthropic');
      const direct = (dialect: string, capability: (wire: any) => boolean, groupPolicy: (group: any) => boolean) => {
        const group = source.deploymentGroups.find((row: any) => {
          const deployment = anthropicMember(row);
          return row.enabled && row.addressable !== false && row.clientDialectId === dialect
            && row.operation.providerDialectId === messages && deployment !== undefined
            && row.canonicalModelId === deployment.modelId && deployment.limits.maxOutputTokens >= 8192
            && capability(deployment.native?.messagesWire) && groupPolicy(row);
        });
        assert.ok(group, `reviewed Anthropic Group with the required instruction and thinking contract for ${dialect}`);
        return servingAlone(source, group, anthropicMember(group).deploymentId);
      };
      const preserved = direct(messages, (wire) => wire?.midConversationSystem === 'accepted',
        (group) => !group.operation.fidelityAdmission.requestModes.includes('best_effort'));
      const manual = direct(messages, (wire) => wire?.midConversationSystem === 'absent' && wire.adaptiveThinking === 'absent'
        && wire.thinkingBlock === 'accepted' && wire.outputEffort === 'absent', permitsHoist);
      const translated = direct('openai.responses', (wire) => wire?.midConversationSystem === 'accepted', permitsHoist);
      const refused = direct('openai.chat-completions', (wire) => wire?.midConversationSystem === 'accepted', (group) => !permitsHoist(group));
      const rows: [string, any, string, Record<string, unknown>, boolean][] = [
        ['effective strict policy preserves plain Messages', preserved, 'best_effort', { messages: history.slice(0, 1) }, true],
        ['native instruction stays in history', preserved, 'strict', { messages: history }, true],
        ['manual deployment refuses a mid-conversation instruction', manual, 'strict', { messages: history }, false],
        ['manual deployment keeps tool results first and budgets adaptive thinking', manual, 'best_effort', { messages: toolHistory, thinking: { type: 'adaptive' } }, true],
        ['manual deployment replaces effort alone', manual, 'best_effort', { messages: history.slice(0, 1), output_config: { effort: 'low' } }, true],
        ['Responses refuses a strict rewrite', translated, 'strict', { input: history }, false],
        ['Responses places a later instruction next to the user turn', translated, 'best_effort', { input: history }, true],
        ['Responses keeps the stable user cache marker before a folded instruction', translated, 'best_effort',
          { input: [history[0], history[2], history[1], history[3]] }, true],
        ['Chat refuses an unreviewed instruction rewrite', refused, 'best_effort', { messages: history }, false],
      ];
      return {
        authority: retainAuthorityClosure(withGroups(source, [preserved, manual, translated, refused]), [...new Set([preserved, manual, translated, refused].map((group: any) => group.groupId))]),
        cases: rows.map(([name, group, fidelity, body, accepted]) => {
          const client = group.clientDialectId;
          const resource = client === messages ? 'messages' : client === 'openai.responses' ? 'responses' : 'chat.completions';
          const maximum = resource === 'messages' ? 'max_tokens' : resource === 'responses' ? 'max_output_tokens' : 'max_completion_tokens';
          const deployment = deployments.get(group.deploymentIds[0]);
          return {
            name, cell: { dialect: messages }, operation: `${resource}.create`, fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity },
            input: { model: group.publicModelId, [maximum]: 8192, ...(resource === 'responses' ? { store: false } : {}), ...body },
            accepted, calls: Number(accepted),
            fixtures: accepted ? [nativeFixture({ dialect: messages, upstreamModelId: deployment.upstreamModelId }, false)] : [],
          };
        }),
      };
    },
  },
  {
    family: 'reasoning-default', modes: ['embedded', 'gateway-client'],
    test: 'native Messages sends the selected deployment’s omitted-reasoning default',
    build: () => {
      const { authority, cells } = qualificationAuthority();
      const deployment = authority.deployments.find((row: any) => row.native?.messagesWire?.omittedReasoning === 'adaptive');
      const cell = cells.find((row) => row.deploymentId === deployment?.deploymentId && row.dialect === 'anthropic.messages');
      assert.ok(cell, 'a reviewed Messages deployment with an omitted-reasoning default');
      const groups = authority.deploymentGroups.filter((group: any) => group.publicModelId === cell.alias).map((group: any) => group.groupId);
      return {
        authority: retainAuthorityClosure(authority, groups),
        cases: [{ name: 'omitted reasoning', cell, operation: 'messages.create', accepted: true,
          input: { model: cell.alias, messages: [{ role: 'user', content: 'Ready?' }], max_tokens: 512 },
          fixtures: [nativeFixture(cell, false)], upstreamBody: { thinking: { type: 'adaptive' } } }],
      };
    },
  },
  {
    family: 'context-fit', modes: ['embedded', 'gateway-client'],
    test: 'context fit prefers a larger eligible window only when the text request needs it',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const dialect = 'openai.chat-completions';
      let pair: [any, any] | undefined;
      let group: any;
      for (const candidate of source.deploymentGroups) {
        if (!candidate.enabled || candidate.addressable === false || candidate.clientDialectId !== dialect || candidate.operation.providerDialectId !== dialect) continue;
        const members = candidate.deploymentIds.map((id: string) => deployments.get(id)).filter((member: any) => member.enabled && member.limits.contextWindowTokens);
        for (const [index, small] of members.entries()) {
          const large = members.slice(index + 1).find((member: any) => member.limits.contextWindowTokens > small.limits.contextWindowTokens + 128
            && member.providerId !== small.providerId && member.upstreamModelId === small.upstreamModelId);
          if (large && (!pair || small.limits.contextWindowTokens < pair[0].limits.contextWindowTokens)) {
            pair = [small, large];
            group = candidate;
          }
        }
      }
      assert.ok(group && pair, 'a Chat Group with differently sized provider windows for the same model');
      const [small, large] = pair;
      const cell = { dialect, upstreamModelId: small.upstreamModelId };
      return {
        authority: retainAuthorityClosure(source, [group.groupId]),
        // Only the two compared members are ready to serve.
        credentials: Object.fromEntries(pair.map((member: any) => [member.credentialResolverRef.reference, 'obvious-context-fixture-key'])),
        cases: [1, small.limits.contextWindowTokens * 4].map((size: number) => ({
          name: `text of ${size}`, cell, operation: 'chat.completions.create', accepted: true,
          input: { model: group.publicModelId, messages: [{ role: 'user', content: size === 1 ? 'a' : { $repeat: 'a', count: size } }], max_completion_tokens: 64 },
          fixtures: [nativeFixture(cell, false)],
          // A text that only fits the larger window goes there.
          ...(size === 1 ? {} : { checkGateway: ({ upstream }: ReferenceRun) => {
            assert.ok(upstream[0]!.url.startsWith(large.providerApiOrigin), `the larger window serves: ${upstream[0]!.url}`);
          } }),
        })).concat([{
          // The Group advertises the larger window, so when the member that fits
          // fails retryably the text is not retried on the one it does not fit.
          name: 'text the smaller window misses after the larger fails', cell, operation: 'chat.completions.create', accepted: false, calls: 1,
          input: { model: group.publicModelId, messages: [{ role: 'user', content: { $repeat: 'a', count: small.limits.contextWindowTokens * 4 } }], max_completion_tokens: 64 },
          fixtures: [{ status: 503, json: { error: { message: 'fixture unavailable' } } }],
          checkGateway: ({ upstream }: ReferenceRun) => {
            assert.equal(upstream.length, 1, 'only the member the text fits is tried');
            assert.ok(upstream[0]!.url.startsWith(large.providerApiOrigin), `the larger window was tried: ${upstream[0]!.url}`);
          },
        } as any]),
      };
    },
  },
  {
    family: 'projection-report', modes: ['embedded', 'gateway-client'],
    test: 'Chat and Messages preserve the gateway disclosure when Responses output contains encrypted reasoning',
    build: ({ authority, cells }) => {
      const reportField = 'x-tokedex-fidelity-v1';
      const ciphertext = 'invented-private-reasoning';
      const summary = 'Visible plan.';
      const bufferedFixture = (cell: any) => {
        const { json } = nativeFixture(cell, false);
        const reasoning = { type: 'reasoning', id: 'rs_fixture', summary: [{ type: 'summary_text', text: summary }], encrypted_content: ciphertext };
        return { json: { ...json, output: [reasoning, ...json.output] } };
      };
      const responsesStream = (cell: any, stage: string) => {
        const response = nativeFixture(cell, false).json;
        const message = response.output[0];
        const reasoning = { type: 'reasoning', id: 'rs_fixture', summary: [] };
        const completed = { ...reasoning, encrypted_content: ciphertext };
        const events: any[] = [
          { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
          { type: 'response.output_item.added', output_index: 0, item: reasoning },
          { type: 'response.output_item.added', output_index: 1, item: { ...message, status: 'in_progress', content: [] } },
          { type: 'response.content_part.added', output_index: 1, item_id: message.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
          { type: 'response.output_text.delta', output_index: 1, item_id: message.id, content_index: 0, delta: message.content[0].text, logprobs: [] },
          { type: 'response.output_text.done', output_index: 1, item_id: message.id, content_index: 0, text: message.content[0].text, logprobs: [] },
          { type: 'response.content_part.done', output_index: 1, item_id: message.id, content_index: 0, part: message.content[0] },
          { type: 'response.output_item.done', output_index: 1, item: message },
          { type: 'response.output_item.done', output_index: 0, item: completed },
        ];
        if (stage !== 'interrupted') {
          const failed = stage === 'failure';
          events.push({ type: failed ? 'response.failed' : 'response.completed', response: {
            ...response, output: [completed, message], ...(failed ? { status: 'failed', error: { code: 'server_error', message: 'Fixture failure' } } : {}),
          } });
        }
        return { text: events.map((event, sequence_number) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join('') };
      };
      const cases: any[] = [];
      for (const cell of cells.filter((row: any) => row.dialect === 'openai.responses' && ['openai.chat-completions', 'anthropic.messages'].includes(row.clientDialect))) {
        const chat = cell.clientDialect === 'openai.chat-completions';
        for (const stage of ['buffered', 'completion', 'failure', 'interrupted']) {
          const failed = stage === 'failure' || stage === 'interrupted';
          const buffered = stage === 'buffered';
          cases.push({
            name: `${cell.clientDialect} ${stage}`, cell, operation: `${chat ? 'chat.completions' : 'messages'}.${buffered ? 'create' : 'stream'}`,
            input: { model: cell.model, messages: [{ role: 'user', content: 'Reply ready.' }], ...(chat ? {} : { max_tokens: 64 }) },
            fixtures: [buffered ? bufferedFixture(cell) : responsesStream(cell, stage)], accepted: !failed, calls: 1,
            sensitiveValues: [ciphertext],
            // The reasoning summary is visible; the ciphertext is withheld and disclosed once, in the stream's report.
            checkGateway: ({ golden }: ReferenceRun) => {
              assert.ok(!JSON.stringify(golden.outcome).includes(ciphertext), 'ciphertext must remain private');
              const outcome = golden.outcome as any;
              if (failed) {
                assert.equal(outcome.accepted, false);
                assert.deepEqual(outcome.error.projectionReport.degradations.map((item: any) => item.code), ['provider.degradation.response.encrypted_reasoning_omitted']);
                return;
              }
              if (buffered) {
                const visible = chat ? [outcome.result.choices[0].message.reasoning_content, outcome.result.choices[0].message.content]
                  : outcome.result.content.map((part: any) => part.thinking ?? part.text);
                assert.deepEqual(visible, [summary, 'ready λ']);
                return;
              }
              const frames = outcome.result.filter((packet: any) => packet[reportField]);
              assert.equal(frames.length, 1, 'one report per stream');
              if (chat) assert.deepEqual(frames[0].choices, []);
              else assert.equal(frames[0].type, 'message_delta');
              assert.deepEqual(frames[0][reportField].degradations.map((item: any) => item.code), ['provider.degradation.response.encrypted_reasoning_omitted']);
            },
          });
        }
      }
      return { authority, cases };
    },
  },
  {
    family: 'attachment', modes: ['embedded', 'gateway-client'],
    test: 'Rust returns the complete buffered Gemini attachment in both modes',
    build: ({ authority, geminiCell }) => {
      const fixture = nativeFixture(geminiCell, false);
      fixture.json.candidates[0].content.parts = [{ inlineData: { mimeType: 'application/octet-stream', data: { $repeat: 'AAEC', count: 4 * 1024 * 1024 } } }];
      return {
        authority,
        cases: [{ name: '16 MiB buffered attachment', cell: geminiCell, operation: 'generate_content.create', accepted: true,
          input: { model: geminiCell.model, contents: [{ role: 'user', parts: [{ text: 'Return the attachment.' }] }] }, fixtures: [fixture] }],
      };
    },
  },
];
