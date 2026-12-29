import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { testStaticAuthentication } from '../../../engine/src/compiled-authentication.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { createCompiledGatewayApp } from './app.js';
import { COMPILED_GATEWAY_TEST_INPUT, createCompiledGatewayTestComposition } from './app.fixtures.js';
import { compiledAnthropicMessagesBinding, compiledOpenAiChatBinding, compiledResponsesBinding } from './standard-bindings.js';

const variants = [
  { name: 'text-only' },
  { name: 'null-state', reasoning: { type: 'reasoning', id: 'rs_invented', summary: [], encrypted_content: null } },
  { name: 'id-only', reasoning: { type: 'reasoning', id: 'rs_invented' } },
  { name: 'empty-summary', reasoning: { type: 'reasoning', id: 'rs_invented', summary: [] } },
  { name: 'plain-content', reasoning: { type: 'reasoning', id: 'rs_invented', summary: [], content: [{ type: 'reasoning_text', text: 'Invented reasoning.' }] } },
  { name: 'summary', reasoning: { type: 'reasoning', id: 'rs_invented', summary: [{ type: 'summary_text', text: 'Invented plan.' }] } },
  { name: 'encrypted-id', reasoning: { type: 'reasoning', id: 'rs_invented', encrypted_content: 'invented-opaque-state' } },
  { name: 'encrypted-empty', reasoning: { type: 'reasoning', id: 'rs_invented', summary: [], encrypted_content: 'invented-opaque-state' } },
  { name: 'encrypted-summary', reasoning: { type: 'reasoning', id: 'rs_invented', summary: [{ type: 'summary_text', text: 'Invented plan.' }], encrypted_content: 'invented-opaque-state' } },
] as const;

// Select an invented test-catalogue model by wire traits, not production names or counts.
const input = COMPILED_GATEWAY_TEST_INPUT;
const dialects = ['openai.chat-completions', 'anthropic.messages'];
const deployment = (id: string) => input.deployments.find((entry) => entry.deploymentId === id)!;
const model = input.deploymentGroups.find((group) => dialects.every((dialect) => input.deploymentGroups.some((candidate) =>
  candidate.publicModelId === group.publicModelId && candidate.clientDialectId === dialect
  && candidate.deploymentIds.every((id) => deployment(id).operations.every((operation) => operation.providerDialectId === 'openai.responses')))))?.publicModelId;
assert.ok(model);

function mockedGateway(fetchImpl: typeof fetch) {
  const env = { TOKEDEX_VERIFIER_ROOT: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' };
  return createCompiledGatewayApp({
    tenantId: input.tenantId,
    compiled: { input, composition: createCompiledGatewayTestComposition(), ports: { authentication: testStaticAuthentication(), continuationStore: createInMemoryContinuationLeaseStore(), fetchImpl } },
    bindings: [compiledOpenAiChatBinding(), compiledAnthropicMessagesBinding(), compiledResponsesBinding()],
    authEnv: env,
    auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', env) } },
  });
}

for (const variant of variants) for (const dialect of ['chat', 'messages'] as const) for (const stream of [false, true]) for (const policy of ['strict', 'best_effort']) {
  test(`unasked reasoning disclosure ${variant.name} ${dialect} stream=${stream} ${policy}`, async () => {
    const message = { type: 'message', id: 'msg_invented', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Invented answer.', annotations: [] }] };
    const reasoning = 'reasoning' in variant ? variant.reasoning : undefined;
    const output = [...(reasoning === undefined ? [] : [reasoning]), message];
    const response = { id: 'resp_invented', object: 'response', created_at: 1, model: 'invented-upstream', status: 'completed', output, usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } };
    const events: unknown[] = [{ type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress', output: [] } }];
    let sequence = 1;
    for (const [index, item] of output.entries()) {
      events.push({ type: 'response.output_item.added', sequence_number: sequence++, output_index: index, item: item.type === 'reasoning'
        ? { type: 'reasoning', id: item.id, summary: [], status: 'in_progress' }
        : { ...item, status: 'in_progress', content: [] } });
      if ('summary' in item && Array.isArray(item.summary) && item.summary.length > 0) {
        const text = 'Invented plan.';
        const base = { output_index: index, item_id: item.id, summary_index: 0 };
        events.push({ type: 'response.reasoning_summary_part.added', sequence_number: sequence++, ...base, part: { type: 'summary_text', text: '' } });
        events.push({ type: 'response.reasoning_summary_text.delta', sequence_number: sequence++, ...base, delta: text });
        events.push({ type: 'response.reasoning_summary_text.done', sequence_number: sequence++, ...base, text });
        events.push({ type: 'response.reasoning_summary_part.done', sequence_number: sequence++, ...base, part: { type: 'summary_text', text } });
      }
      if (item.type === 'reasoning' && 'content' in item) {
        const base = { output_index: index, item_id: item.id, content_index: 0 };
        events.push({ type: 'response.content_part.added', sequence_number: sequence++, ...base, part: { type: 'reasoning_text', text: '' } });
        events.push({ type: 'response.reasoning_text.delta', sequence_number: sequence++, ...base, delta: 'Invented reasoning.' });
        events.push({ type: 'response.reasoning_text.done', sequence_number: sequence++, ...base, text: 'Invented reasoning.' });
        events.push({ type: 'response.content_part.done', sequence_number: sequence++, ...base, part: { type: 'reasoning_text', text: 'Invented reasoning.' } });
      }
      if (item.type === 'message') {
        events.push({ type: 'response.content_part.added', sequence_number: sequence++, output_index: index, item_id: item.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
        events.push({ type: 'response.output_text.delta', sequence_number: sequence++, output_index: index, item_id: item.id, content_index: 0, delta: 'Invented answer.', logprobs: [] });
        events.push({ type: 'response.output_text.done', sequence_number: sequence++, output_index: index, item_id: item.id, content_index: 0, text: 'Invented answer.', logprobs: [] });
        events.push({ type: 'response.content_part.done', sequence_number: sequence++, output_index: index, item_id: item.id, content_index: 0, part: message.content[0] });
      }
      events.push({ type: 'response.output_item.done', sequence_number: sequence++, output_index: index, item });
    }
    events.push({ type: 'response.completed', sequence_number: sequence++, response });
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const mockFetch: typeof fetch = async (destination, init) => {
      const url = String(destination);
      assert.equal(new URL(url).pathname, '/v1/responses');
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url, body });
      return body.stream === true
        ? new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
        : Response.json(response);
    };
    const { app, runtime } = mockedGateway(mockFetch);
    try {
      const result = await app.request(dialect === 'chat' ? '/v1/chat/completions' : '/v1/messages', {
        method: 'POST', headers: { authorization: 'Bearer master', 'content-type': 'application/json', 'x-tokedex-fidelity-policy': policy },
        body: JSON.stringify({ model, stream, max_tokens: 64, messages: [{ role: 'user', content: 'Hi' }] }),
      });
      const wire = await result.text();
      assert.equal(calls.length, 1, wire);
      assert.equal(calls[0]!.body.stream, stream);
      assert.equal(Object.hasOwn(calls[0]!.body, 'include'), false);
      // A Chat or Messages client cannot name a stored response, so nothing is stored.
      assert.equal(calls[0]!.body.store, false);
      assert.equal(Object.hasOwn(calls[0]!.body, 'reasoning'), false);
      assert.equal(result.status, 200, wire);
      assert.equal(/"error"/.test(wire), false, wire);
      assert.equal(wire.includes('Invented answer.'), true, wire);
      assert.equal(wire.includes('Invented reasoning.'), variant.name === 'plain-content', wire);
      assert.equal(wire.includes('Invented plan.'), variant.name.endsWith('summary') && variant.name !== 'empty-summary', wire);
      const terminal = stream ? wire.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>)
        .find((entry) => entry['x-tokedex-fidelity-v1'] !== undefined)?.['x-tokedex-fidelity-v1'] : undefined;
      const report = (stream ? terminal ?? null : JSON.parse(result.headers.get('x-tokedex-fidelity-v1') ?? 'null')) as { policy: string; fidelity: string; degradations: { code: string }[] } | null;
      if (variant.name.startsWith('encrypted-')) {
        const selected = input.deploymentGroups.find((group) => group.publicModelId === model && group.clientDialectId === (dialect === 'chat' ? 'openai.chat-completions' : 'anthropic.messages'))!;
        const effective = singleWireOperation(selected).fidelityAdmission.requestModes.includes(policy as 'strict' | 'best_effort') ? policy : 'strict';
        assert.equal(report?.policy, effective);
        assert.equal(report?.fidelity, 'lossy_transform');
        assert.deepEqual(report?.degradations.map((entry) => entry.code), ['provider.degradation.response.encrypted_reasoning_omitted']);
      } else {
        assert.equal(report?.fidelity ?? 'native', 'native');
        assert.deepEqual(report?.degradations ?? [], []);
      }
      if (stream) assert.match(wire, dialect === 'chat' ? /\[DONE\]/ : /event: message_stop/);
      assert.doesNotMatch(wire, /invented-opaque-state/);
    } finally {
      await runtime.close();
    }
  });
}

for (const dialect of ['chat', 'messages'] as const) for (const timing of ['early', 'late', 'terminal'] as const) for (const outcome of (timing === 'late' ? ['completed', 'failed', 'eof'] : ['completed'])) test(`${timing} ciphertext disclosure does not hold ${dialect} text until the provider terminal (${outcome})`, async () => {
  const encoder = new TextEncoder();
  const frame = (event: unknown) => encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
  let upstream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let calls = 0;
  const reasoning = { type: 'reasoning', id: 'rs_late', summary: [], encrypted_content: 'invented-late-state' };
  const message = { type: 'message', id: 'msg_late', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Early answer.', annotations: [] }] };
  const response = { id: 'resp_late', object: 'response', created_at: 1, model: 'invented-upstream', status: 'completed', output: [reasoning, message], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } };
  const { app, runtime } = mockedGateway(async () => {
    calls += 1;
    return new Response(new ReadableStream({ start(controller) {
      upstream = controller;
      for (const event of [
        { type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress', output: timing === 'early' ? [reasoning] : [] } },
        { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { type: 'reasoning', id: reasoning.id, summary: [] } },
        { type: 'response.output_item.added', sequence_number: 2, output_index: 1, item: { ...message, status: 'in_progress', content: [] } },
        { type: 'response.content_part.added', sequence_number: 3, output_index: 1, item_id: message.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', sequence_number: 4, output_index: 1, item_id: message.id, content_index: 0, delta: 'Early answer.', logprobs: [] },
      ]) controller.enqueue(frame(event));
    } }), { headers: { 'content-type': 'text/event-stream' } });
  });
  const abort = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let terminalReleased = false;
  try {
    const result = await app.request(dialect === 'chat' ? '/v1/chat/completions' : '/v1/messages', {
      method: 'POST', signal: abort.signal,
      headers: { authorization: 'Bearer master', 'content-type': 'application/json', 'x-tokedex-fidelity-policy': 'strict' },
      body: JSON.stringify({ model, stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'Hi' }] }),
    });
    assert.equal(result.status, 200);
    const header = JSON.parse(result.headers.get('x-tokedex-fidelity-v1') ?? 'null') as { fidelity: string } | null;
    assert.equal(header?.fidelity ?? null, timing === 'early' ? 'lossy_transform' : null, 'headers disclose exactly the loss known at HTTP commitment');
    reader = result.body!.getReader();
    let wire = '';
    const decoder = new TextDecoder();
    const early = async () => {
      while (!wire.includes('Early answer.')) {
        const step = await reader!.read();
        assert.equal(step.done, false);
        wire += decoder.decode(step.value);
      }
    };
    await assert.doesNotReject(async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([early(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('first text waited for terminal')), 2000); })]); }
      finally { clearTimeout(timer); }
    });
    assert.equal(terminalReleased, false);
    for (const event of [
      { type: 'response.output_text.done', sequence_number: 5, output_index: 1, item_id: message.id, content_index: 0, text: 'Early answer.', logprobs: [] },
      { type: 'response.content_part.done', sequence_number: 6, output_index: 1, item_id: message.id, content_index: 0, part: message.content[0] },
      { type: 'response.output_item.done', sequence_number: 7, output_index: 1, item: message },
      { type: 'response.output_item.done', sequence_number: 8, output_index: 0, item: timing === 'terminal' ? { type: 'reasoning', id: reasoning.id, summary: [] } : reasoning },
      ...(outcome === 'eof' ? [] : [{ type: outcome === 'failed' ? 'response.failed' : 'response.completed', sequence_number: 9, response: outcome === 'failed' ? { ...response, status: 'failed', error: { code: 'server_error', message: 'Invented provider failure.' } } : response }]),
    ]) upstream!.enqueue(frame(event));
    upstream!.close();
    terminalReleased = true;
    while (true) { const step = await reader.read(); if (step.done) break; wire += decoder.decode(step.value); }
    assert.equal(calls, 1);
    assert.doesNotMatch(wire, /invented-late-state/);
    const packets = wire.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
    if (outcome === 'completed') assert.doesNotMatch(wire, /"error"/);
    else {
      assert.equal(packets.filter((packet) => packet.error !== undefined).length, 1, 'preserve one public error terminal');
      assert.doesNotMatch(wire, /"finish_reason":"stop"|event: message_stop|"stop_reason":"end_turn"/);
      if (dialect === 'messages' && outcome === 'failed') assert.match(wire, /"type":"api_error","message":"upstream unavailable"/);
    }
    const terminal = packets.find((packet) => packet['x-tokedex-fidelity-v1'] !== undefined)!;
    assert.ok(terminal);
    if (outcome === 'completed') {
      if (dialect === 'chat') assert.deepEqual(terminal.choices, []);
      else assert.equal(terminal.type, 'message_delta');
    }
    const report = terminal['x-tokedex-fidelity-v1'] as { policy: string; fidelity: string; degradations: unknown[] };
    assert.equal(report.policy, 'strict');
    assert.equal(report.fidelity, 'lossy_transform');
    assert.equal(report.degradations.length, 1);
  } finally {
    abort.abort();
    await reader?.cancel().catch(() => undefined);
    await runtime.close();
  }
});

for (const dialect of ['chat', 'messages'] as const) test(`explicit ${dialect} effort preserves the selected fixture admission and outbound controls`, async () => {
  const selected = input.deploymentGroups.find((group) => group.publicModelId === model && group.clientDialectId === (dialect === 'chat' ? 'openai.chat-completions' : 'anthropic.messages'))!;
  const acceptsEffort = singleWireOperation(selected).effectiveBehaviorBindings.some((binding) => binding.parameterBindings.some((parameter) => parameter.parameterId === 'reasoning.effort'));
  assert.equal(acceptsEffort, dialect === 'messages', 'the independent fixture admits Messages effort, not Chat effort');
  let outbound: Record<string, unknown> | undefined;
  const { app, runtime } = mockedGateway(async (_url, init) => {
    outbound = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json({ id: 'resp_effort', object: 'response', created_at: 1, model: 'invented-upstream', status: 'completed', output: [
      { type: 'message', id: 'msg_effort', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Answer.', annotations: [] }] },
    ], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } });
  });
  try {
    const post = (policy: Record<string, string>) => app.request(dialect === 'chat' ? '/v1/chat/completions' : '/v1/messages', {
      method: 'POST', headers: { authorization: 'Bearer master', 'content-type': 'application/json', ...policy },
      body: JSON.stringify({ model, max_tokens: 64, messages: [{ role: 'user', content: 'Hi' }], ...(dialect === 'chat' ? { reasoning_effort: 'high' } : { output_config: { effort: 'high' } }) }),
    });
    const result = await post({ 'x-tokedex-fidelity-policy': 'strict' });
    const wire = await result.text();
    if (!acceptsEffort) {
      assert.equal(result.status, 422, wire);
      assert.match(wire, /reasoning effort.*not supported/);
      assert.equal(outbound, undefined);
      // A Group that approves dropping the unbound effort serves it at its best-effort default, without the effort, and reports the loss.
      const admission = singleWireOperation(selected).fidelityAdmission;
      if (admission.defaultMode !== 'best_effort' || !admission.degradationDecisions.some((decision) => decision.degradationId === 'drop-unbound-reasoning-effort')) return;
      const dropped = await post({});
      assert.equal(dropped.status, 200, await dropped.text());
      // Read through a closure: the assertion above narrowed `outbound` to undefined, but the mock has set it since.
      const sent = ((): Record<string, unknown> | undefined => outbound)();
      assert.ok(sent !== undefined, 'the best-effort request is dispatched');
      assert.equal((sent.reasoning as { effort?: unknown } | undefined)?.effort, undefined);
      const report = JSON.parse(dropped.headers.get('x-tokedex-fidelity-v1') ?? 'null') as { policy: string; degradations: { path: string }[] } | null;
      assert.equal(report?.policy, 'best_effort');
      assert.ok(report?.degradations.some((degradation) => degradation.path === '$.reasoning.effort'), JSON.stringify(report));
      return;
    }
    assert.equal(result.status, 200, wire);
    assert.deepEqual(outbound?.reasoning, { effort: 'high' });
    assert.equal(Object.hasOwn(outbound, 'include'), false);
    assert.equal(outbound.store, false);
  } finally { await runtime.close(); }
});

for (const stream of [false, true]) test(`unapproved interleaved reasoning remains refused without restarting generation, stream=${stream}`, async () => {
  let calls = 0;
  const response = { id: 'resp_unapproved', object: 'response', created_at: 1, model: 'invented-upstream', status: 'completed', output: [
    { type: 'message', id: 'msg_unapproved', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Answer.', annotations: [] }] },
    { type: 'reasoning', id: 'rs_unapproved', summary: [{ type: 'summary_text', text: 'Reasoning after visible text.' }], encrypted_content: 'invented-opaque-state' },
  ], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } };
  const { app, runtime } = mockedGateway(async () => {
    calls += 1;
    return stream ? new Response([
      { type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.completed', sequence_number: 1, response },
    ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } }) : Response.json(response);
  });
  try {
    const result = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { authorization: 'Bearer master', 'content-type': 'application/json', 'x-tokedex-fidelity-policy': 'strict' },
      body: JSON.stringify({ model, stream, messages: [{ role: 'user', content: 'Hi' }] }),
    });
    const wire = await result.text();
    assert.equal(calls, 1);
    assert.equal(result.status, stream ? 200 : 422, wire);
    assert.match(wire, /"error"/);
    assert.doesNotMatch(wire, /invented-opaque-state/);
  } finally { await runtime.close(); }
});
