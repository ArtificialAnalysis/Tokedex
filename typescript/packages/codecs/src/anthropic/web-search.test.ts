import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  assertCanonicalResponse,
  assertCanonicalResponseRequest,
  assertModelStreamEvent,
  fidelityDecision,
  providerEgressContext,
  type CanonicalResponseRequest,
} from '@tokedex/core/ir';
import { canonicalizeCompiledAnthropicRequest } from './native/cross-dialect.js';
import { decodeCompiledAnthropicRequest } from './native/decode-request.js';
import { encodeCompiledAnthropicResponse } from './native/encode-response.js';
import { createAnthropicPublicEventProjector } from './public-canonical.js';
import { validateAnthropicStreamEvent } from './stream-validation.js';
import { validateAnthropicMessageResponse } from './response-validation.js';
import { createResponsesStreamDecoder } from '../responses/provider/stream-decoder.js';
import { OPENAI_RESPONSES_PROFILE } from '../responses/provider/profile.js';
import { ANTHROPIC_MESSAGES_PROFILE as profile } from './provider/profile.js';
import { analyzeAnthropicRequest } from './provider/analyze-request.js';
import { createAnthropicStreamDecoder } from './provider/stream-decoder.js';
import { decodeAnthropicResponse } from './provider/decode-response.js';
import { encodeAnthropicRequest } from './provider/encode-request.js';
import { translatesAnthropicWebSearch } from './provider/custom-tools.js';
import { publicCitation, publicSearchBlocks, validAnthropicSearchOptions } from './web-search.js';

const context = { profile, publicResponseIdFor: () => 'resp_search' };
const options = { translateWebSearch: true };
const model = 'fixture-search';
const request: CanonicalResponseRequest = {
  model, stream: true, input: 'Look this up.', maxOutputTokens: 1024,
  tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }, { type: 'web_search' }],
  toolChoice: 'auto',
};
const message = {
  id: 'msg_search', type: 'message', role: 'assistant', model, stop_reason: 'end_turn', stop_sequence: null,
  usage: { input_tokens: 10, output_tokens: 20 },
};
const url = 'https://example.org/reference';
const server = { type: 'server_tool_use', id: 'srvtoolu_s', name: 'web_search', input: { query: 'example' } };
const result = {
  type: 'web_search_tool_result', tool_use_id: server.id,
  content: [{ type: 'web_search_result', url, title: 'Reference', encrypted_content: 'private-result' }],
};
const citation = { type: 'web_search_result_location', url, title: 'Reference', encrypted_index: 'private-index', cited_text: 'Answer.' };
const search = { type: 'web_search_call', status: 'completed', id: server.id, idSource: 'provider', action: { type: 'search', query: 'example', sources: [{ type: 'url', url }] } };
const annotation = { type: 'url_citation', title: 'Reference', url, startIndex: 0, endIndex: 7 };
const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' };
const declaration = { type: 'web_search_20250305', name: 'web_search' };
const client = { name: 'lookup', input_schema: { type: 'object' } };
const body = { model, stream: true, max_tokens: 1024, messages: [{ role: 'user', content: request.input }] };
const native = { nativeSearch: true, policy: 'best_effort', degradationDecisions: [] } as const;

function compiled(input: unknown) {
  const { request } = canonicalizeCompiledAnthropicRequest(decodeCompiledAnthropicRequest(input, association));
  assertCanonicalResponseRequest(request);
  return request;
}

describe('Messages server web search', () => {
  it('decodes versioned hosted tools without treating user functions as server tools', () => {
    for (const type of ['web_search_20250305', 'web_search_20260209', 'web_search_20260318']) {
      const parsed = compiled({ ...body, tools: [client, { ...declaration, type }], tool_choice: { type: 'auto' } });
      assert.deepEqual(parsed.tools, request.tools);
      assert.equal(parsed.toolChoice, 'auto');
    }
    const local = compiled({ ...body, tools: [{ ...client, name: 'web_search' }], tool_choice: { type: 'tool', name: 'web_search' } });
    assert.deepEqual(local.tools, [{ type: 'function', name: 'web_search', parameters: client.input_schema }]);
    assert.deepEqual(local.toolChoice, { type: 'function', name: 'web_search' });
  });

  it('keeps an explicit search cap and the caller’s own choice on Messages', () => {
    for (const tool_choice of [{ type: 'auto' }, { type: 'tool', name: 'web_search' }]) {
      const tools = [client, { ...declaration, max_uses: 8 }];
      const parsed = compiled({ ...body, tools, tool_choice });
      assert.deepEqual(parsed.tools?.[1], { type: 'web_search', extensions: { 'anthropic.messages': { max_uses: 8 } } });
      assert.deepEqual(parsed.toolChoice, tool_choice.type === 'tool' ? { type: 'web_search' } : 'auto');
      assert.equal(translatesAnthropicWebSearch(parsed, 'strict'), false);
      assert.deepEqual(analyzeAnthropicRequest(parsed, profile, 'strict').issues.map(({ path }) => path), tool_choice.type === 'tool' ? ['$.toolChoice'] : []);
      const report = analyzeAnthropicRequest(parsed, profile, 'best_effort');
      const encoded = encodeAnthropicRequest(parsed, providerEgressContext(
        profile, 'https://provider.test/v1/messages', undefined, fidelityDecision(profile, report, 'best_effort'),
      ));
      assert.deepEqual(encoded['tools'], tools);
      assert.deepEqual(encoded['tool_choice'], tool_choice);
    }
  });

  it('preserves Messages betas, metadata, thinking and cache boundaries on a native search', () => {
    const beta = 'interleaved-thinking-2025-05-14';
    const headers = new Headers({ 'anthropic-version': '2023-06-01', 'anthropic-beta': beta });
    const cache_control = { type: 'ephemeral' };
    const searchBody = {
      ...body,
      tools: [{ ...declaration, max_uses: 8 }], tool_choice: { type: 'tool', name: 'web_search' },
      thinking: { type: 'disabled' }, temperature: 1, metadata: { user_id: 'example' },
      system: [{ type: 'text', text: 'Find a source.', cache_control }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Check.', cache_control }] }],
    };
    const envelope = decodeCompiledAnthropicRequest(searchBody, association, headers);
    assert.throws(() => canonicalizeCompiledAnthropicRequest(envelope, { ...native, nativeSearch: false }), /beta/);
    assert.throws(() => canonicalizeCompiledAnthropicRequest(envelope, { ...native, policy: 'strict' }), /beta/);
    const { request: parsed, degradations } = canonicalizeCompiledAnthropicRequest(envelope, native);
    assert.deepEqual(degradations, []);
    assert.deepEqual(parsed.providerOptions?.anthropic?.betas, [beta]);
    const wire = {
      midConversationSystem: 'absent', thinkingBlock: 'accepted', adaptiveThinking: 'absent',
      outputEffort: 'absent', disabledThinking: 'accepted',
    } as const;
    const encoded = encodeAnthropicRequest(parsed, providerEgressContext(
      profile, 'https://provider.test/v1/messages', undefined, fidelityDecision(profile, analyzeAnthropicRequest(parsed, profile, 'best_effort', wire), 'best_effort'),
    ), wire);
    assert.deepEqual(encoded, searchBody);
    // The declaration's own mark travels too, unless the target has no field for one.
    const marked = decodeCompiledAnthropicRequest({ ...body, tools: [{ ...declaration, cache_control }] }, association);
    const { request: search } = canonicalizeCompiledAnthropicRequest(marked, native);
    assert.deepEqual(encodeAnthropicRequest(search, providerEgressContext(
      profile, 'https://provider.test/v1/messages', undefined, fidelityDecision(profile, analyzeAnthropicRequest(search, profile, 'best_effort', wire), 'best_effort'),
    ), wire)['tools'], [{ ...declaration, cache_control }]);
    assert.throws(() => canonicalizeCompiledAnthropicRequest(marked, { ...native, nativeSearch: false, degradationDecisions: [] }), /breakpoint/);
  });

  it('counts completed and failed searches against max_uses until fresh user content', () => {
    const search = (max_uses: number, ...turns: unknown[]) => {
      const { request: parsed } = canonicalizeCompiledAnthropicRequest(decodeCompiledAnthropicRequest({
        ...body, tools: [{ ...declaration, max_uses }, client], messages: [...body.messages, ...turns],
      }, association), native);
      return validAnthropicSearchOptions(parsed.tools![0]!)?.['max_uses'];
    };
    const first = { role: 'assistant', content: [server, result, { type: 'tool_use', name: 'lookup', id: 'call', input: {} }] };
    const continueTurn = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'done' }] };
    const failed = { role: 'assistant', content: [
      { ...server, id: 'srvtoolu_second' },
      { ...result, tool_use_id: 'srvtoolu_second', content: { type: 'web_search_tool_result_error', error_code: 'unavailable' } },
    ] };
    assert.equal(search(3, first, continueTurn), 2);
    assert.equal(search(3, first, continueTurn, failed), 1);
    assert.throws(() => search(2, first, continueTurn, failed), /limit exhausted/);
    assert.equal(search(2, first, continueTurn, failed, { role: 'user', content: 'Start again.' }), 2);
  });

  it('retains Messages domain filters when a search resumes with a reduced budget', () => {
    const first = { role: 'assistant', content: [server, result, { type: 'tool_use', name: 'lookup', id: 'call', input: {} }] };
    const next = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'done' }] };
    for (const key of ['allowed_domains', 'blocked_domains']) {
      const domains = ['example.org', 'docs.example.net'];
      for (const cap of [{}, { max_uses: 8 }]) {
        const tool = { ...declaration, [key]: domains, ...cap };
        const envelope = decodeCompiledAnthropicRequest({
          ...body, tools: [tool, client], messages: [...body.messages, first, next],
        }, association);
        const { request: parsed } = canonicalizeCompiledAnthropicRequest(envelope, native);
        assertCanonicalResponseRequest(parsed);
        assert.equal(translatesAnthropicWebSearch(parsed, 'strict'), false);
        assert.deepEqual(validAnthropicSearchOptions(parsed.tools![0]!), {
          [key]: domains, ...('max_uses' in cap ? { max_uses: 7 } : {}),
        });
        // The engine projects the prior server blocks separately before
        // dispatch. Exercise the resumed tool declaration on a fresh input.
        const resumed = { ...parsed, input: 'Continue.' };
        const report = analyzeAnthropicRequest(resumed, profile, 'best_effort');
        const encoded = encodeAnthropicRequest(resumed, providerEgressContext(
          profile, 'https://provider.test/v1/messages', undefined, fidelityDecision(profile, report, 'best_effort'),
        ));
        assert.deepEqual(encoded['tools'], [{ ...tool, ...('max_uses' in cap ? { max_uses: 7 } : {}) }, client]);
      }
    }
  });

  it('rejects ambiguous declarations, invalid limits and restrictions it cannot enforce', () => {
    for (const tools of [
      [declaration, declaration], [declaration, { ...client, name: 'web_search' }],
      [{ ...declaration, type: 'web_search_future' }], [{ ...declaration, name: 'lookup' }],
      [{ ...declaration, allowed_domains: ['example.org'], blocked_domains: ['example.net'] }],
      ...[[], [''], ['   '], [42], [null], 'example.org', null].flatMap((value) => [
        [{ ...declaration, allowed_domains: value }], [{ ...declaration, blocked_domains: value }],
      ]),
      ...[0, -1, null, 2.5, '8', Number.MAX_SAFE_INTEGER + 1].map((max_uses) => [{ ...declaration, max_uses }]),
    ]) assert.throws(() => compiled({ ...body, tools }));
    const conflicting = { type: 'web_search', extensions: { 'anthropic.messages': { max_uses: 8, blocked_domains: [] } } } as const;
    assert.equal(analyzeAnthropicRequest({ ...request, tools: [conflicting] }, profile, 'best_effort').fidelity, 'unsupported');
  });

  it('projects only visible web results and citations, and accepts their next-turn replay', () => {
    const raw = { ...message, content: [server, result, { type: 'text', text: 'Answer.', citations: [citation] }] };
    const decoded = decodeAnthropicResponse(raw, context, 'anthropic', options);
    const projected = encodeCompiledAnthropicResponse(decoded, message);
    validateAnthropicMessageResponse(projected);
    const caller = { type: 'direct' };
    assert.deepEqual(projected.content, [
      { ...server, caller },
      { ...result, caller, content: [{ type: 'web_search_result', url, title: url, encrypted_content: '', page_age: null }] },
      { type: 'text', text: 'Answer.', citations: [{ ...citation, encrypted_index: '', cited_text: '' }] },
    ]);
    for (const content of [raw.content, projected.content]) {
      const next = compiled({ ...body, tools: [declaration], messages: [
        ...body.messages, { role: 'assistant', content }, { role: 'user', content: 'Check another source.' },
      ] });
      assert.doesNotMatch(JSON.stringify(next), /private-/);
      assert.ok(Array.isArray(next.input));
      assert.deepEqual(next.input[1], { ...search, assistantMessageId: next.input[2].assistantMessageId });
      assert.deepEqual(next.input[2].content, [{ type: 'output_text', text: 'Answer.', annotations: [annotation] }]);
    }
  });

  it('rejects dangling and mispaired server blocks on public ingress', () => {
    for (const content of [[server], [result], [server, server, result], [server, { ...result, tool_use_id: 'other' }]]) {
      assert.throws(() => compiled({ ...body, messages: [{ role: 'assistant', content }] }), /web search/);
    }
  });

  it('rejects credentials in translated citation and search result URLs', () => {
    const call = { type: 'web_search_call', id: 's', status: 'completed', assistantMessageId: 'assistant' } as const;
    for (const url of ['https://reader@example.org/', 'https://:placeholder@example.org/']) {
      assert.throws(() => publicCitation({ ...annotation, type: 'url_citation', url }, '$'), /Invalid Anthropic web search URL/);
      const action = { type: 'search', sources: [{ type: 'url', url }] };
      assert.throws(() => publicSearchBlocks({ ...call, action }), /Invalid Anthropic web search URL/);
    }
  });

  it('keeps an undisclosed query absent and carries page actions without inventing searches', () => {
    const call = { type: 'web_search_call', id: 's', status: 'completed', assistantMessageId: 'assistant' } as const;
    const sources = [{ type: 'url', url }];
    for (const [action, input] of [
      [{ type: 'search', sources }, {}],
      [{ type: 'open_page', url }, { type: 'open_page', url }],
      [{ type: 'find_in_page', url, pattern: 'source' }, { type: 'find_in_page', url, pattern: 'source' }],
    ] as const) {
      const content = publicSearchBlocks({ ...call, action });
      assert.deepEqual(content[0].input, input);
      const replay = compiled({ ...body, messages: [{ role: 'assistant', content }] });
      assert.ok(Array.isArray(replay.input));
      assert.deepEqual(replay.input[0].action, { sources: [], ...action });
    }
    assert.deepEqual(publicSearchBlocks({ ...call, status: 'failed', action: { type: 'search' } })[1].content,
      { type: 'web_search_tool_result_error', error_code: 'unavailable' });
    assert.throws(() => publicSearchBlocks({ ...call, status: 'in_progress', action: { type: 'search' } }), /Incomplete/);
    assert.throws(() => publicSearchBlocks({ ...call, action: { type: 'open_page', url: 'javascript:bad' } }), /URL/);
  });

  it('waits for a complete Responses search and keeps its blocks out of client tool JSON', () => {
    const decoder = createResponsesStreamDecoder({ ...context, profile: OPENAI_RESPONSES_PROFILE });
    const projector = createAnthropicPublicEventProjector();
    const response = { id: 'resp_search', model, object: 'response', created_at: 1, status: 'in_progress', output: [] };
    const tool = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '', status: 'in_progress' };
    const call = { type: 'web_search_call', id: 'ws_1', status: 'in_progress' };
    const done = { ...call, status: 'completed', action: { type: 'search', queries: ['first', 'second'] } };
    const clientDone = { ...tool, arguments: '{}', status: 'completed' };
    const frames = [
      { type: 'response.created', response },
      { type: 'response.output_item.added', output_index: 0, item: tool },
      { type: 'response.output_item.added', output_index: 1, item: call },
      { type: 'response.web_search_call.searching', output_index: 1, item_id: call.id },
      { type: 'response.output_item.done', output_index: 1, item: done },
      { type: 'response.function_call_arguments.done', output_index: 0, item_id: tool.id, arguments: '{}' },
      { type: 'response.output_item.done', output_index: 0, item: clientDone },
      { type: 'response.completed', response: { ...response, status: 'completed', output: [clientDone, done] } },
    ].flatMap((event, sequence_number) => decoder.decode({ ...event, sequence_number }))
      .flatMap((event) => projector.project(event));
    decoder.finish();
    assert.deepEqual(frames.map((record) => record.kind === 'event' && record.event), [
      'message_start', 'content_block_start', 'content_block_delta', 'content_block_stop',
      'content_block_start', 'content_block_delta', 'content_block_stop',
      'content_block_start', 'content_block_stop', 'message_delta', 'message_stop',
    ]);
    assert.match(JSON.stringify(frames[5]), /first.+second/);
  });

  it('admits only a plain best-effort search beside ordinary client tools', () => {
    const report = analyzeAnthropicRequest(request, profile, 'best_effort');
    assert.notEqual(report.fidelity, 'unsupported', JSON.stringify(report.issues));
    const body = encodeAnthropicRequest(request, providerEgressContext(
      profile, 'https://provider.test/v1/messages', undefined, fidelityDecision(profile, report, 'best_effort'),
    ));
    assert.deepEqual(body['tools'], [
      { name: 'lookup', input_schema: { type: 'object' } },
      { type: 'web_search_20250305', name: 'web_search' },
    ]);
    assert.deepEqual(body['tool_choice'], { type: 'auto' });
    assert.equal(translatesAnthropicWebSearch(request, 'best_effort'), true);
    assert.equal(translatesAnthropicWebSearch(request, 'strict'), false);
    assert.equal(analyzeAnthropicRequest(request, profile, 'strict').fidelity, 'native');
    for (const tool of [{ type: 'web_search_preview' }, { type: 'web_search', filters: { allowed_domains: ['example.org'] } }] as const) {
      const [streamed, whole] = [true, false].map((stream) => analyzeAnthropicRequest({ ...request, stream, tools: [tool] }, profile, 'best_effort'));
      assert.deepEqual(streamed, whole);
    }
  });

  it('pairs a server call and result and converts its citations only for translated requests', () => {
    const raw = { ...message, content: [server, result, { type: 'text', text: 'Answer.', citations: [citation] }] };
    const response = decodeAnthropicResponse(raw, context, 'anthropic', options).responses[0]!;
    assertCanonicalResponse(response);
    const [call, text] = response.output;
    assert.ok(call?.type === 'web_search_call' && text?.type === 'message');
    const { extensions, ...said } = call;
    assert.deepEqual(said, { ...search, assistantMessageId: text.assistantMessageId });
    // Claude's own pair is kept for the next turn. The rest of the answer names nothing of it.
    assert.deepEqual(extensions, { 'anthropic.messages': { call: server, result } });
    assert.deepEqual(text.content, [{ type: 'output_text', text: 'Answer.', annotations: [annotation] }]);
    assert.doesNotMatch(JSON.stringify([said, text]), /private-/);
    const original = decodeAnthropicResponse(raw, context).responses[0]!;
    assert.deepEqual(original.output.map((item) => item.type), ['opaque', 'opaque', 'message']);
    assert.match(JSON.stringify(original), /private-result/);
  });

  it('keeps adjacent text blocks in one translated search answer with part-local citations', () => {
    const texts = [
      { type: 'text', text: 'Answer.', citations: [citation] },
      { type: 'text', text: ' ' + url, citations: [citation] },
    ];
    const raw = { ...message, content: [server, result, ...texts] };
    const decoder = createAnthropicStreamDecoder(context, 'anthropic', options);
    const events = [
      { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
      { type: 'content_block_start', index: 0, content_block: server },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: result },
      { type: 'content_block_stop', index: 1 },
      ...texts.flatMap(({ text }, i) => [
        { type: 'content_block_start', index: i + 2, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: i + 2, delta: { type: 'citations_delta', citation } },
        { type: 'content_block_delta', index: i + 2, delta: { type: 'text_delta', text } },
        { type: 'content_block_stop', index: i + 2 },
      ]),
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } },
      { type: 'message_stop' },
    ].flatMap((event) => decoder.decode(event.type, event));
    decoder.finish();
    for (const event of events) assertModelStreamEvent(event);
    const terminal = events.at(-1)?.event;
    assert.ok(terminal?.type === 'response.completed');
    const buffered = decodeAnthropicResponse(raw, context, 'anthropic', options).responses[0]!;
    for (const response of [buffered, terminal.response]) {
      assertCanonicalResponse(response);
      assert.deepEqual(response.output.map((item) => item.type), ['web_search_call', 'message']);
      const answer = response.output[1];
      assert.ok(answer?.type === 'message');
      assert.deepEqual(answer.content, texts.map(({ text }) => ({
        type: 'output_text', text, annotations: [{ ...annotation, endIndex: text.length }],
      })));
    }
    assert.deepEqual(events.flatMap(({ event }) => event.type === 'response.output_item.done' ? [event.item.type] : []), ['web_search_call', 'message']);
    assert.deepEqual(events.flatMap(({ event }) => event.type === 'response.output_text.annotation.added' ? [event.contentIndex] : []), [0, 1]);
    assert.deepEqual(decodeAnthropicResponse(raw, context).responses[0]!.output.map((item) => item.type), ['opaque', 'opaque', 'message', 'message']);
    assert.equal(decodeAnthropicResponse({ ...message, content: texts }, context, 'anthropic', options).responses[0]!.output.length, 2);
  });

  it('streams search, cited text and a client call at contiguous public indices', () => {
    const decoder = createAnthropicStreamDecoder(context, 'anthropic', options);
    const events = [
      { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
      { type: 'content_block_start', index: 0, content_block: { ...server, input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"ex' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 'ample"}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: result },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'citations_delta', citation } },
      { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Answer.' } },
      { type: 'content_block_stop', index: 2 },
      { type: 'content_block_start', index: 3, content_block: { type: 'tool_use', name: 'lookup', id: 'toolu_f', input: {} } },
      { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '{"source":1}' } },
      { type: 'content_block_stop', index: 3 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } },
      { type: 'message_stop' },
    ].flatMap((event) => decoder.decode(event.type, event));
    decoder.finish();
    for (const event of events) assertModelStreamEvent(event);
    assert.deepEqual(events.flatMap(({ event }) => event.type === 'response.output_item.done' ? [[event.outputIndex, event.item.type]] : []), [
      [0, 'web_search_call'], [1, 'message'], [2, 'function_call'],
    ]);
    const terminal = events.at(-1)?.event;
    assert.ok(terminal?.type === 'response.completed');
    const [call, text, client] = terminal.response.output;
    assert.ok(text?.type === 'message' && client?.type === 'function_call');
    assert.deepEqual(call, { ...search, assistantMessageId: client.assistantMessageId, extensions: { 'anthropic.messages': { call: server, result } } });
    assert.deepEqual(text.content, [{ type: 'output_text', text: 'Answer.', annotations: [annotation] }]);
    assert.equal(client.arguments, '{"source":1}');
    assert.equal(client.callId, 'toolu_f');

    const projector = createAnthropicPublicEventProjector();
    const projected = events.flatMap((event) => projector.project(event)).map((record) => {
      assert.equal(record.kind, 'event');
      validateAnthropicStreamEvent(record.event, record.data);
      return record.data as Record<string, unknown>;
    });
    assert.doesNotMatch(JSON.stringify(projected), /private-/);
    const starts = projected.filter((event) => event['type'] === 'content_block_start');
    assert.deepEqual(starts.map((event) => [event['index'], (event['content_block'] as Record<string, unknown>)['type']]), [
      [0, 'server_tool_use'], [1, 'web_search_tool_result'], [2, 'text'], [3, 'tool_use'],
    ]);
    assert.deepEqual(projected[2]?.['delta'], { type: 'input_json_delta', partial_json: JSON.stringify(server.input) });
    assert.deepEqual(projected.filter((event) => event['type'] === 'content_block_delta' && event['index'] === 2).map((event) => event['delta']), [
      { type: 'text_delta', text: 'Answer.' },
      { type: 'citations_delta', citation: { ...citation, encrypted_index: '', cited_text: '' } },
    ]);
  });

  it('preserves all provider queries without inventing a primary query', () => {
    const decode = (input: unknown) => decodeAnthropicResponse({
      ...message, content: [{ ...server, input }, result],
    }, context, 'anthropic', options).responses[0]!.output[0];
    const queries = ['first', 'second'];
    const call = decode({ queries });
    assert.ok(call?.type === 'web_search_call');
    assert.deepEqual(call.action, { type: 'search', queries, sources: search.action.sources });
    for (const input of [{}, { queries: [] }, { queries: [' '] }, { query: 'ok', queries: [42] }, { type: 'open_page', url }]) {
      assert.throws(() => decode(input), /search/i);
    }
  });

  it('marks server errors as failed and rejects unpaired blocks or malformed sources', () => {
    const decode = (...content: unknown[]) => decodeAnthropicResponse({ ...message, content }, context, 'anthropic', options).responses[0]!;
    const error = { ...result, content: { type: 'web_search_tool_result_error', error_code: 'unavailable' } };
    const call = decode(server, error).output[0];
    assert.ok(call?.type === 'web_search_call');
    assert.equal(call.status, 'failed');
    assert.equal(call.action['sources'], undefined);
    assert.throws(() => decode(server), /no matching result/);
    assert.throws(() => decode(server, { ...result, tool_use_id: 'unknown' }), /no matching call/);
    assert.throws(() => decode(server, result, result), /no matching call/);
    assert.throws(() => decode(server, { ...result, content: [{ type: 'web_search_result', url: 'bad' }] }), /URL/);
  });
});
