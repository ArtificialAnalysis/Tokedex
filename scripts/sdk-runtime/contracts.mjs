import { singleWireOperation } from '../../typescript/packages/provider-configuration/dist/group-operations.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { nativeFixture, responseText, streamText } from './fixtures.mjs';
import { assertParsedAnswer, generatedClockFields, normalizeGenerated } from './compare.mjs';
import { normalizeNative } from './native-compare.mjs';
import { retainAuthorityClosure, singletonQualificationAuthority } from './authority.mjs';
import { sealArtifact } from '../../typescript/packages/provider-configuration/dist/index.js';
import { validateCompiledAuthority } from '../../typescript/packages/provider-runtime-assets/dist/compiled-runtime-authority.js';

const facts = JSON.parse(readFileSync(new URL('../../typescript/catalogue/sdk-runtime/provider-facts.v1.json', import.meta.url), 'utf8'));

const protocolHttpErrors = [
  {"id":"openai-status-first","provider":"openai","status":503,"error":{"type":"invalid_request_error","code":"invalid_request_error","message":"temporarily unavailable"},"expected":"ServiceUnavailable"},
  {"id":"openai-foreign-google-status","provider":"openai","status":503,"error":{"status":"INVALID_ARGUMENT","message":"temporarily unavailable"},"expected":"ServiceUnavailable"},
  {"id":"openai-foreign-anthropic-type","provider":"openai","status":400,"error":{"type":"overloaded_error","message":"malformed request"},"expected":"BadRequest"},
  {"id":"openai-context-message","provider":"openai","status":400,"error":{"message":"maximum context reached"},"expected":"ContextWindowExceeded"},
  {"id":"openai-safety-message","provider":"openai","status":400,"error":{"message":"content policy refused"},"expected":"ContentRisk"},
  {"id":"compatible-name-google","provider":"compatible-google","status":503,"error":{"status":"INVALID_ARGUMENT","message":"temporarily unavailable"},"expected":"ServiceUnavailable"},
  {"id":"compatible-name-anthropic","provider":"compatible-anthropic","status":503,"error":{"type":"invalid_request_error","message":"temporarily unavailable"},"expected":"ServiceUnavailable"},
  {"id":"anthropic-invalid-request-priority","provider":"anthropic","status":503,"error":{"type":"invalid_request_error","message":"malformed request"},"expected":"BadRequest"},
  {"id":"anthropic-context-type-priority","provider":"anthropic","status":503,"error":{"type":"invalid_request_error","message":"prompt is too long"},"expected":"ContextWindowExceeded"},
  {"id":"anthropic-auth-type-priority","provider":"anthropic","status":400,"error":{"type":"authentication_error","message":"authentication refused"},"expected":"Authentication"},
  {"id":"anthropic-permission-type-priority","provider":"anthropic","status":400,"error":{"type":"permission_error","message":"permission refused"},"expected":"PermissionDenied"},
  {"id":"anthropic-api-type-priority","provider":"anthropic","status":429,"error":{"type":"api_error","message":"provider unavailable"},"expected":"ServerError"},
  {"id":"anthropic-timeout-type-priority","provider":"anthropic","status":400,"error":{"type":"timeout_error","message":"provider unavailable"},"expected":"ServerError"},
  {"id":"anthropic-conflict-type-priority","provider":"anthropic","status":400,"error":{"type":"conflict_error","message":"provider unavailable"},"expected":"ServerError"},
  {"id":"anthropic-unknown-type-status","provider":"anthropic","status":529,"error":{"type":"unrecognized_fixture_type","message":"provider unavailable"},"expected":"ServiceUnavailable"},
  {"id":"anthropic-foreign-google-status","provider":"anthropic","status":503,"error":{"status":"INVALID_ARGUMENT","message":"provider unavailable"},"expected":"ServiceUnavailable"},
  {"id":"anthropic-rate-limit-control","provider":"anthropic","status":400,"error":{"type":"rate_limit_error","message":"rate limited"},"expected":"RateLimit"},
  {"id":"google-unknown-status","provider":"google","status":400,"error":{"status":"UNKNOWN","message":"provider unavailable"},"expected":"ServerError"},
  {"id":"google-deadline-status","provider":"google","status":400,"error":{"status":"DEADLINE_EXCEEDED","message":"provider unavailable"},"expected":"ServerError"},
  {"id":"google-not-found-status","provider":"google","status":503,"error":{"status":"NOT_FOUND","message":"model not found"},"expected":"BadRequest"},
  {"id":"google-context-status-priority","provider":"google","status":503,"error":{"status":"INVALID_ARGUMENT","message":"input token count too long"},"expected":"ContextWindowExceeded"},
  {"id":"google-permission-priority","provider":"google","status":400,"error":{"status":"PERMISSION_DENIED","message":"prompt is too long"},"expected":"PermissionDenied"},
  {"id":"google-foreign-anthropic-type","provider":"google","status":400,"error":{"type":"overloaded_error","message":"malformed request"},"expected":"BadRequest"},
  {"id":"google-unmapped-status-http-fallback","provider":"google","status":503,"error":{"status":"OUT_OF_RANGE","message":"provider unavailable"},"expected":"ServiceUnavailable"},
  {"id":"google-unavailable-control","provider":"google","status":400,"error":{"status":"UNAVAILABLE","message":"provider unavailable"},"expected":"ServiceUnavailable"},
  {"id":"google-credential-detail","provider":"google","status":400,"error":{"status":"INVALID_ARGUMENT","message":"credential refused","details":[{"reason":"API_KEY_INVALID"}]},"credential_fault":true,"expected":"BadRequest"},
  {"id":"openai-retained-redirect","provider":"openai","status":399,"error":{"type":"authentication_error","message":"refused"},"expected":"ServerError"},
  {"id":"anthropic-retained-redirect","provider":"anthropic","status":302,"error":{"type":"authentication_error","message":"refused"},"expected":"ServerError"},
  {"id":"google-retained-redirect","provider":"google","status":302,"error":{"status":"UNAUTHENTICATED","message":"refused"},"expected":"ServerError"},
  {"id":"openai-malformed-category","provider":"openai","status":503,"error":{"status":["INVALID_ARGUMENT"],"message":"temporarily unavailable"},"expected":"ServiceUnavailable"},
  {"id":"google-malformed-category","provider":"google","status":503,"error":{"status":["INVALID_ARGUMENT"],"message":"temporarily unavailable"},"expected":"ServiceUnavailable"},
  {"id":"openai-retry-hint-ownership","provider":"openai","status":429,"error":{"message":"rate limited"},"headers":{"retry-after-ms":"7","retry-after":"9"},"retry_after_ms":9000,"expected":"RateLimit"},
  {"id":"anthropic-retry-hint-ownership","provider":"anthropic","status":429,"error":{"message":"rate limited"},"headers":{"retry-after-ms":"7","retry-after":"9"},"retry_after_ms":7,"expected":"RateLimit"},
  {"id":"google-retry-hint-ownership","provider":"google","status":429,"error":{"message":"rate limited"},"headers":{"retry-after-ms":"7","retry-after":"9"},"retry_after_ms":9000,"expected":"RateLimit"},
  {"id":"openai-context-raw-body","provider":"openai","status":400,"error":{},"body_text":"maximum context reached","expected":"ContextWindowExceeded"},
  {"id":"google-context-raw-body","provider":"google","status":400,"error":{},"body_text":"input token count too large","expected":"ContextWindowExceeded"},
];

const backgroundCases = ['responses.create', 'responses.stream'].flatMap((operation) =>
  ['request', 'extension'].map((carrier) => ({
    name: `background/${operation}/${carrier}`,
    command: {
      operation,
      customModels: [{ model: 'fixture-background', protocol: 'openai.chat-completions', baseUrl: 'http://127.0.0.1:9' }],
      input: {
        model: 'fixture-background', input: 'Reply ready.', store: false,
        ...(carrier === 'request' ? { background: true } : { extensions: { 'openai.responses': { background: true } } }),
      },
      fixtures: [],
    },
  })));

function target(authority, cells, accept) {
  for (const cell of cells) {
    if (cell.dialect !== 'openai.chat-completions') continue;
    const group = authority.deploymentGroups.find((candidate) => candidate.publicModelId === cell.alias && candidate.clientDialectId === cell.dialect);
    if (group?.enabled && accept(group, cell)) return { cell, group };
  }
  throw new Error('installed authority lacks the required public contract target');
}

function failure(output) {
  return output.error ?? (Array.isArray(output.result) ? output.result.find((event) => event.type === 'run.failed')?.error : undefined);
}

function finalResponse(output, operation) {
  if (operation === 'tools.run') return output.result.finalResponse;
  if (operation === 'tools.stream') {
    const terminal = output.result.filter((event) => ['run.completed', 'run.failed', 'run.cancelled'].includes(event.type));
    assert.equal(terminal.length, 1, 'run publishes exactly one terminal');
    assert.equal(terminal[0].type, 'run.completed');
    return terminal[0].result.finalResponse;
  }
  return output.result;
}

function toolFixture(cell, streamed) {
  const fixture = nativeFixture(cell, streamed);
  const call = { id: 'call_fixture', type: 'function', function: { name: 'lookup', arguments: '{"key":"λ"}' } };
  if (!streamed) {
    fixture.json.choices[0] = { index: 0, message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' };
  } else {
    const event = { id: 'upstream-fixture', created: 1, model: cell.upstreamModelId, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, ...call }] }, finish_reason: 'tool_calls' }] };
    fixture.text = `data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`;
  }
  return fixture;
}

function assertRunIdentity(output, command) {
  if (!output.ok || !command.operation.startsWith('tools.')) return;
  // A Responses stream names its response inside its first event; a Chat chunk names it at the top.
  const identities = command.fixtures.map((fixture) => fixture.json ?? (fixture.text ?? '').split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6))).map((event) => event.response ?? event)[0]);
  const check = (response, index) => {
    assert.equal(response.id, identities[index].id, 'run keeps the terminal upstream response ID');
    assert.equal(response.model, identities[index].model, 'run keeps the actual upstream model');
  };
  if (command.operation === 'tools.run') {
    output.result.steps.forEach((step, index) => check(step.response, index));
    check(output.result.finalResponse, output.requests.length - 1);
  } else {
    output.result.filter((event) => event.type === 'step.completed').forEach((event, index) => check(event.step.response, index));
    for (const event of output.result.filter((event) => event.type === 'run.completed')) {
      event.result.steps.forEach((step, index) => check(step.response, index));
      check(event.result.finalResponse, output.requests.length - 1);
    }
  }
}

/** What a result row records about the narrowed authority its case ran on. */
function closureInputAuthority(scope, source, authority) {
  return {
    scope,
    sourceAuthorityDigest: source.contentDigest,
    authorityDigest: authority.contentDigest,
    groupIds: authority.deploymentGroups.map((group) => group.groupId),
    deploymentIds: authority.deployments.map((deployment) => deployment.deploymentId),
  };
}

function singletonScope(source, cell) {
  const authority = singletonQualificationAuthority(source, cell);
  return { authority, inputAuthority: closureInputAuthority('singleton-policy-dependency-closure', source, authority) };
}

function standaloneReviewedHostScenarios(credentials, authority) {
  const cases = [];
  // A row no catalogue deployment serves is reached only through its standalone factory: one outside
  // catalogue admission, or an admitted one the catalogue has no offering on yet.
  const served = new Set(authority.deployments.map((deployment) => deployment.providerId));
  // A slotted host's origin is a template that only a resolved deployment fills, so it has no standalone
  // factory call to check; its resolved URL is covered by the account-scoped host tests.
  for (const host of facts.openAiCompatibleHosts.filter((row) => !served.has(row.providerId) && row.slots === undefined)) {
    const selected = { providerId: host.providerId, dialect: 'openai.chat-completions', upstreamModelId: 'fixture-standalone-model' };
    for (const operation of ['responses.create', 'responses.stream']) {
      const streamed = operation.endsWith('.stream');
      cases.push({
        name: `standalone-reviewed-host/${host.providerId}/${operation}`,
        contract: 'core.public-provider-canonical-invocation',
        command: { credentials: { ...credentials, [host.credential]: 'fixture-key' }, operation, fidelity: 'strict',
          coreProvider: { providerId: host.providerId, dialect: selected.dialect, model: selected.upstreamModelId, origin: host.origin, credential: host.credential },
          input: { model: 'fixture-caller-model', input: 'Reply ready.', maxOutputTokens: 17 }, fixtures: [nativeFixture(selected, streamed)],
        },
        check(output) {
          assert.equal(output.ok, true, JSON.stringify(output.error));
          assert.equal(output.requests.length, 1);
          const sent = output.requests[0];
          assert.equal(sent.method, 'POST');
          assert.equal(sent.url, new URL(`${host.pathPrefix ?? '/v1'}/chat/completions`, host.origin).href);
          assert.equal(sent.body.model, selected.upstreamModelId);
          assert.equal(sent.body[host.maxTokensField ?? 'max_completion_tokens'], 17);
          assert.equal(sent.body[host.maxTokensField === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens'], undefined);
          if (streamed) {
            assert.equal(streamText(output.result.map((event) => event.event)), 'ready λ');
            assert.equal(output.result.filter((event) => event.event.type === 'response.completed').length, 1);
          } else assert.equal(responseText(output.result.responses[0]), 'ready λ');
        },
      });
    }
    if (host.thinkingChunks === true) cases.push(...thinkingChunkScenarios(host, selected, credentials));
  }

  return cases;
}

// A thinking-chunk host (Mistral) replays reasoning as a thinking chunk and answers in text and thinking chunks.
function terminalResponse(events) {
  return events.map((event) => event.event).findLast((event) => ['response.completed', 'response.incomplete', 'response.failed'].includes(event.type))?.response;
}

function thinkingChunkScenarios(host, selected, credentials) {
  const think = (text, extra = {}) => ({ type: 'thinking', thinking: [{ type: 'text', text }], ...extra });
  const base = { id: 'upstream-fixture', created: 1, model: selected.upstreamModelId };
  const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
  const frame = (data) => `data: ${JSON.stringify(data)}\n\n`;
  const chunk = (delta, finish = null) => frame({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] });
  const fixtures = {
    'responses.create': { json: { ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: [think('Think'), think(' twice'), { type: 'text', text: 'ready λ' }] }, finish_reason: 'stop' }], usage } },
    'responses.stream': { text: [
      chunk({ role: 'assistant', content: [think('Think', { closed: false })] }),
      chunk({ content: [think(' twice'), { type: 'text', text: 'ready' }] }),
      chunk({ content: ' λ' }, 'stop'),
      frame({ ...base, object: 'chat.completion.chunk', choices: [], usage }),
      'data: [DONE]\n\n',
    ].join('') },
  };
  // A refusal beside a chunk list has no place in the answer, so it fails the turn, buffered or streamed.
  const refused = { role: 'assistant', content: [think('Think'), { type: 'text', text: 'ready' }], refusal: 'no' };
  const { refusal, ...listed } = refused;
  // Split across deltas, in either order, the stream fails as it does with both in one delta.
  const refusals = [
    ['create', 'responses.create', { json: { ...base, object: 'chat.completion', choices: [{ index: 0, message: refused, finish_reason: 'stop' }], usage } }],
    ['stream', 'responses.stream', { text: [chunk(refused, 'stop'), 'data: [DONE]\n\n'].join('') }],
    ['stream-list-then-refusal', 'responses.stream', { text: [chunk(listed), chunk({ refusal }, 'stop'), 'data: [DONE]\n\n'].join('') }],
    ['stream-refusal-then-list', 'responses.stream', { text: [chunk({ role: 'assistant', refusal }), chunk({ content: listed.content }, 'stop'), 'data: [DONE]\n\n'].join('') }],
  ];
  const refusalScenarios = refusals.map(([suffix, operation, fixture]) => ({
    name: `standalone-reviewed-host/${host.providerId}/thinking-chunks.refusal-beside-list.${suffix}`,
    contract: 'core.public-provider-canonical-invocation',
    command: { credentials: { ...credentials, [host.credential]: 'fixture-key' }, operation, fidelity: 'strict',
      coreProvider: { providerId: host.providerId, dialect: selected.dialect, model: selected.upstreamModelId, origin: host.origin, credential: host.credential, retries: { maxAttempts: 1 } },
      input: { model: 'fixture-caller-model', input: 'Reply ready.' }, fixtures: [fixture],
    },
    check(output) {
      assert.equal(output.ok, false, 'a refusal beside a chunk list never completes');
      assert.equal(output.requests.length, 1);
      assert.equal(output.error.kind, 'Provider');
      assert.equal(output.error.subkind, 'ServerError');
    },
  }));
  return [...Object.entries(fixtures).map(([operation, fixture]) => {
    const streamed = operation.endsWith('.stream');
    return {
      name: `standalone-reviewed-host/${host.providerId}/thinking-chunks.${operation.split('.')[1]}`,
      contract: 'core.public-provider-canonical-invocation',
      // Stream event order around an item's end is not pinned across languages; the request and terminal response are.
      compare: streamed ? 'terminal' : 'all',
      command: { credentials: { ...credentials, [host.credential]: 'fixture-key' }, operation, fidelity: 'strict',
        coreProvider: { providerId: host.providerId, dialect: selected.dialect, model: selected.upstreamModelId, origin: host.origin, credential: host.credential },
        input: { model: 'fixture-caller-model', instructions: 'Be brief.', seed: 5, maxOutputTokens: 17, input: [
          { type: 'message', role: 'user', content: 'Reply ready.' },
          { type: 'reasoning', assistantMessageId: 'fixture-turn', content: [{ type: 'reasoning_text', text: 'Weigh λ' }], summary: [] },
          { type: 'message', role: 'assistant', assistantMessageId: 'fixture-turn', content: [{ type: 'output_text', text: 'ready', annotations: [] }] },
          { type: 'message', role: 'user', content: 'Again.' },
        ] }, fixtures: [fixture],
      },
      check(output) {
        assert.equal(output.ok, true, JSON.stringify(output.error));
        const sent = output.requests[0].body;
        assert.deepEqual(sent.messages, [
          { role: 'system', content: 'Be brief.' },
          { role: 'user', content: 'Reply ready.' },
          { role: 'assistant', content: [think('Weigh λ'), { type: 'text', text: 'ready' }] },
          { role: 'user', content: 'Again.' },
        ]);
        assert.equal(sent.random_seed, 5);
        assert.equal(sent.max_tokens, 17);
        for (const field of ['seed', 'stream_options', 'max_completion_tokens']) assert.equal(Object.hasOwn(sent, field), false, field);
        let response = output.result.responses?.[0];
        if (streamed) {
          const events = output.result.map((event) => event.event);
          assert.equal(events.filter((event) => event.type === 'response.reasoning_text.delta').map((event) => event.delta).join(''), 'Think twice');
          assert.equal(streamText(events), 'ready λ');
          const terminals = events.filter((event) => event.type === 'response.completed');
          assert.equal(terminals.length, 1);
          response = terminals[0].response;
        }
        assert.equal(response.status, 'completed');
        assert.deepEqual(response.output.map((item) => [item.type, item.status, ...item.content.map((part) => part.text)]), [['reasoning', 'completed', 'Think twice'], ['message', 'completed', 'ready λ']]);
        assert.deepEqual(response.usage, { inputTokens: 3, outputTokens: 2, totalTokens: 5 });
      },
    };
  }), ...refusalScenarios];
}

function manualThinkingScenarios({ authority, cells, credentials }) {
  const manualModels = new Set(facts.anthropic.messagesWire
    .filter(([, wire]) => wire.thinkingBlock === 'accepted' && wire.adaptiveThinking === 'absent' && wire.outputEffort === 'absent')
    .map(([model]) => model));
  const cell = cells.find((candidate) => candidate.providerId === 'anthropic' && manualModels.has(candidate.upstreamModelId)
    && authority.deployments.some((deployment) => deployment.deploymentId === candidate.deploymentId
      && deployment.native?.messagesWire?.thinkingBlock === 'accepted'
      && deployment.native.messagesWire.adaptiveThinking === 'absent'
      && deployment.native.messagesWire.outputEffort === 'absent'));
  assert.ok(cell, 'manual Chat admission needs an installed reviewed manual-only Messages operation');
  const variants = [
    { name: 'provider-maximum', fields: { providerOptions: { anthropic: { max_tokens: 8192 } } }, maximum: 8192 },
    { name: 'extra-maximum', fields: { extra: { anthropic: { max_tokens: 6144 } } }, maximum: 6144 },
    { name: 'maximum-precedence', fields: { maxOutputTokens: 4096, providerOptions: { anthropic: { max_tokens: 8192 } }, extra: { anthropic: { max_tokens: 6144 } } }, maximum: 6144 },
    { name: 'foreign-scoping', fields: { maxOutputTokens: 4096, providerOptions: { google: { cachedContent: 'fixture-cached-content' } }, reasoning: { mode: 'adaptive', effort: 'low', includeThoughts: true } }, maximum: 4096 },
    { name: 'auto-choice', fields: { maxOutputTokens: 4096, tools: '$lookup', providerOptions: { anthropic: { tool_choice: { type: 'auto' } } } }, maximum: 4096 },
    { name: 'unavailable-sampling-controls', fields: { maxOutputTokens: 4096, seed: 42, logprobs: true }, refused: true },
    { name: 'provider-forced-choice', fields: { maxOutputTokens: 4096, tools: '$lookup', providerOptions: { anthropic: { tool_choice: { type: 'any' } } } }, refused: true },
    { name: 'extra-forced-choice', fields: { maxOutputTokens: 4096, tools: '$lookup', extra: { anthropic: { tool_choice: { type: 'any' } } } }, refused: true },
  ];
  return variants.flatMap((variant) => ['chat.create', 'chat.stream'].map((operation) => ({
    name: `manual-thinking/${variant.name}/${operation}`, contract: 'reasoning.installed-messages-wire', dialect: cell.dialect,
    command: { credentials, operation, fidelity: 'best_effort',
      coreProvider: { providerId: cell.providerId, dialect: cell.dialect, model: cell.upstreamModelId, origin: cell.providerApiOrigin, credential: cell.credential, retries: { maxAttempts: 1 } },
      input: { model: 'fixture-caller-model', messages: [{ role: 'user', content: 'Reply ready.' }], reasoning: { mode: 'adaptive', effort: 'low' }, ...variant.fields },
      fixtures: [nativeFixture(cell, operation.endsWith('.stream'))],
    },
    check(output) {
      assert.equal(output.toolExecutions, 0, 'admission never executes a declared tool');
      if (variant.refused) {
        assert.equal(output.ok, false, 'manual thinking must admit the complete request');
        assert.equal(output.requests.length, 0, 'the thinking constraint refuses before transport');
        assert.equal(output.error.kind, 'Configuration');
        assert.equal(output.error.subkind, 'UnsupportedRequest');
        return;
      }
      assert.equal(output.ok, true, JSON.stringify(output.error));
      assert.equal(output.requests.length, 1, 'one admitted manual-thinking call dispatches once');
      assert.equal(output.requests[0].method, 'POST');
      assert.equal(output.requests[0].body.model, cell.upstreamModelId);
      assert.equal(output.requests[0].body.max_tokens, variant.maximum, 'effective native maxima participate in admission');
      assert.deepEqual(output.requests[0].body.thinking, { type: 'enabled', budget_tokens: 1024 });
      assert.equal(output.requests[0].body.output_config, undefined);
      if (variant.name === 'auto-choice') assert.deepEqual(output.requests[0].body.tool_choice, { type: 'auto' });
      const response = operation === 'chat.create' ? output.result : undefined;
      assert.equal(response?.text ?? output.result.map((delta) => delta.text ?? '').join(''), 'ready λ');
      const decision = response?.fidelity ?? output.result.find((delta) => delta.fidelity)?.fidelity;
      assert.ok(decision?.degradations.some((loss) => loss.code === 'provider.degradation.anthropic.adaptive_thinking_manual_budget'));
      if (variant.name === 'foreign-scoping') {
        assert.equal(output.requests[0].body.cachedContent, undefined);
        for (const path of ['$.providerOptions.google', '$.reasoning.includeThoughts']) {
          assert.ok(decision.issues?.some((issue) => issue.path === path && issue.code === 'request.addressed_elsewhere' && issue.fidelity === 'native'), `informational scoping finding ${path}`);
        }
      }
    },
  })));
}

function assistantReplayScenarios({ authority, cells, credentials }) {
  const cell = cells.find((candidate) => candidate.providerId === 'anthropic' && candidate.dialect === 'anthropic.messages' && authority.deploymentGroups.some((group) => group.publicModelId === candidate.alias && group.capabilities.includes('reasoning.signed-state')));
  assert.ok(cell, 'the replay custody contract needs a native Messages route with signed thinking');
  const assistantMessageId = 'fixture-replay-turn';
  const signature = 'opaque-λ-signature';
  const calls = [
    { id: 'call-first', name: 'lookup', arguments: { key: 'first', nested: { left: 1, right: 2 } } },
    { id: 'call-second', name: 'lookup', arguments: { key: 'second' } },
  ];
  const reasoning = { type: 'reasoning', id: 'reasoning-fixture', idSource: 'router', assistantMessageId, status: 'completed', content: [{ type: 'reasoning_text', text: 'native thought' }], summary: [], providerState: [{ type: 'anthropic.thinking', signature }] };
  const message = { type: 'message', id: 'message-fixture', idSource: 'router', assistantMessageId, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'history', annotations: [] }] };
  const whole = {
    role: 'assistant', content: 'history', reasoning: 'native thought', reasoningSignature: signature, toolCalls: calls,
    replay: { schemaVersion: 1, assistantMessageId, items: [reasoning, message, ...calls.map((call, index) => ({ type: 'function_call', id: `function-fixture-${index}`, idSource: 'router', assistantMessageId, status: 'completed', callId: call.id, callIdSource: 'provider', name: call.name, arguments: JSON.stringify(call.arguments) }))] },
  };
  const ordinaryBlocks = [{ type: 'thinking', thinking: 'native thought', signature }, { type: 'text', text: 'history' }, ...calls.map((call) => ({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments }))];
  const convenienceIssue = (field) => ({ path: `$.messages[].${field}`, feature: 'assistant replay convenience view', fidelity: 'unsupported', reason: field === 'toolCalls' ? 'toolCalls contradict replay' : `${field} contradicts replay` });
  const variants = [
    { name: 'whole-assistant', mutate() {} },
    { name: 'optional-views-omitted', mutate(assistant) { delete assistant.reasoning; delete assistant.reasoningSignature; delete assistant.toolCalls; } },
    { name: 'text-part-content', mutate(assistant) { assistant.content = [{ type: 'text', text: 'history' }]; } },
    { name: 'summary-fallback', mutate(assistant) { assistant.replay.items[0].content = []; assistant.replay.items[0].summary = [{ type: 'summary_text', text: 'native thought' }]; } },
    { name: 'empty-optional-views', blocks: [{ type: 'text', text: 'history' }], mutate(assistant) { assistant.reasoning = ''; assistant.toolCalls = []; delete assistant.reasoningSignature; assistant.replay.items = [assistant.replay.items[1]]; } },
    { name: 'content-contradiction', field: 'content', mutate(assistant) { assistant.content = 'caller changed the text'; } },
    { name: 'reasoning-contradiction', field: 'reasoning', mutate(assistant) { assistant.reasoning = 'caller changed the thought'; } },
    { name: 'signature-contradiction', field: 'reasoningSignature', mutate(assistant) { assistant.reasoningSignature += '-changed'; } },
    { name: 'empty-signature-contradiction', field: 'reasoningSignature', mutate(assistant) { assistant.reasoningSignature = ''; } },
    { name: 'tool-arguments-contradiction', field: 'toolCalls', mutate(assistant) { assistant.toolCalls[0].arguments.key = 'caller-changed'; } },
    { name: 'tool-order-contradiction', field: 'toolCalls', mutate(assistant) { assistant.toolCalls.reverse(); } },
    { name: 'empty-tool-contradiction', field: 'toolCalls', mutate(assistant) { assistant.toolCalls = []; } },
    { name: 'object-property-order', mutate(assistant) { assistant.toolCalls[0] = { arguments: { nested: { right: 2, left: 1 }, key: 'first' }, name: 'lookup', id: 'call-first' }; } },
    { name: 'envelope-version', field: 'replay', issue: { path: '$.messages[].replay', feature: 'assistant replay', fidelity: 'unsupported', reason: 'invalid replay envelope' }, mutate(assistant) { assistant.replay.schemaVersion = 2; } },
    { name: 'envelope-group', field: 'replay.items', issue: { path: '$.messages[].replay.items', feature: 'assistant replay grouping', fidelity: 'unsupported' }, mutate(assistant) { assistant.replay.assistantMessageId = 'caller-other-turn'; } },
    { name: 'envelope-incomplete', field: 'replay.items', issue: { path: '$.messages[].replay.items', feature: 'incomplete assistant replay', fidelity: 'unsupported' }, mutate(assistant) { assistant.replay.items[0].status = 'in_progress'; } },
    { name: 'envelope-duplicate-id', field: 'replay.items', issue: { path: '$.messages[].replay.items', feature: 'duplicate replay identity', fidelity: 'unsupported' }, mutate(assistant) { assistant.replay.items[1].id = assistant.replay.items[0].id; } },
  ];
  const cases = variants.flatMap((variant) => ['chat.create', 'chat.stream'].map((operation) => {
    const assistant = structuredClone(whole);
    variant.mutate(assistant);
    const blocks = variant.blocks ?? ordinaryBlocks;
    const messages = [{ role: 'user', content: 'Prior question.' }, assistant,
      ...blocks.filter((block) => block.type === 'tool_use').map((block) => ({ role: 'tool', toolCallId: block.id, content: 'fixture result' })),
      { role: 'user', content: 'Continue.' }];
    return {
      name: `assistant-replay/${variant.name}/${operation}`, contract: 'chat.authoritative-assistant-replay', dialect: cell.dialect,
      command: { authority, credentials, operation, fidelity: 'strict', input: { model: cell.alias, messages, maxOutputTokens: 128 }, fixtures: [nativeFixture(cell, operation.endsWith('.stream'))] },
      check(output) {
        if (variant.field !== undefined) {
          assert.equal(output.ok, false, 'contradictory convenience views refuse before provider work');
          assert.equal(output.requests.length, 0);
          assert.equal(output.error.kind, 'FidelityError');
          assert.equal(output.error.phase, 'request');
          assert.deepEqual(output.error.issues, [variant.issue ?? convenienceIssue(variant.field)], 'the complete refusal finding preserves its path, feature, fidelity and reason');
          return;
        }
        assert.equal(output.ok, true, JSON.stringify(output.error));
        assert.equal(output.requests.length, 1);
        assert.equal(output.requests[0].method, 'POST');
        assert.equal(output.requests[0].body.model, cell.upstreamModelId);
        assert.deepEqual(output.requests[0].body.messages.filter((item) => item.role === 'assistant'), [{ role: 'assistant', content: blocks }], 'ordered authoritative text, thinking, raw signature and calls reach the native request exactly');
        assert.equal(operation === 'chat.create' ? output.result.text : output.result.map((delta) => delta.text ?? '').join(''), 'ready λ');
      },
    };
  }));
  // OpenAI-compatible hosts share the OpenAI Chat codec; a host with a closed request schema carries no refusal.
  const openHosts = new Set(facts.openAiCompatibleHosts.filter((host) => host.requestFields === undefined).map((host) => host.providerId));
  const refusalCell = cells.find((candidate) => openHosts.has(candidate.providerId) && candidate.dialect === 'openai.chat-completions');
  assert.ok(refusalCell, 'refusal replay needs an installed native Chat route');
  for (const operation of ['chat.create', 'chat.stream']) cases.push({
    name: `assistant-replay/refusal-content/${operation}`, contract: 'chat.authoritative-assistant-replay', dialect: refusalCell.dialect,
    command: { authority, credentials, operation, fidelity: 'strict', input: { model: refusalCell.alias, maxOutputTokens: 128, messages: [
      { role: 'user', content: 'Prior question.' },
      { role: 'assistant', content: '', refusal: 'fixture refusal', replay: { schemaVersion: 1, assistantMessageId, items: [{ ...message, content: [{ type: 'refusal', refusal: 'fixture refusal' }] }] } },
      { role: 'user', content: 'Continue.' },
    ] }, fixtures: [nativeFixture(refusalCell, operation.endsWith('.stream'))] },
    check(output) {
      assert.equal(output.ok, true, JSON.stringify(output.error));
      assert.equal(output.requests.length, 1);
      assert.equal(output.requests[0].method, 'POST');
      assert.equal(output.requests[0].body.model, refusalCell.upstreamModelId);
      assert.deepEqual(output.requests[0].body.messages[1], { role: 'assistant', content: null, refusal: 'fixture refusal' }, 'refusal stays separate from the empty ordinary text view');
      assert.equal(operation === 'chat.create' ? output.result.text : output.result.map((delta) => delta.text ?? '').join(''), 'ready λ');
    },
  });
  return cases;
}

function scenarios({ authority, cells, credentials }) {
  const cases = backgroundCases.map((scenario) => ({ ...scenario, contract: 'router.background-refusal', check(output) {
    assert.equal(output.ok, false, 'background execution must refuse');
    assert.equal(output.error.kind, 'BadRequest');
    assert.equal(output.error.message, 'background execution is not implemented by this release');
    assert.equal(output.requests.length, 0, 'background refusal precedes dispatch');
  } }));

  // A custom server is the same server however its URL is written.
  const parseCell = cells.find((candidate) => candidate.dialect === 'openai.responses' && authority.deploymentGroups.some((group) => group.enabled && group.publicModelId === candidate.responsesAlias && ['strict', 'best_effort'].every((mode) => singleWireOperation(group).fidelityAdmission.requestModes.includes(mode))));
  assert.ok(parseCell, 'the installed catalogue supplies a Responses group for typed parsing');
  const chatCell = cells.find((candidate) => candidate.dialect === 'openai.chat-completions');
  for (const [form, baseUrl, dispatched] of [
    ['plain', 'http://127.0.0.1:9', 'http://127.0.0.1:9/v1/chat/completions'],
    ['slash', 'http://127.0.0.1:9/', 'http://127.0.0.1:9/v1/chat/completions'],
    ['v1', 'http://127.0.0.1:9/v1', 'http://127.0.0.1:9/v1/chat/completions'],
    ['v1-slash', 'http://127.0.0.1:9/v1/', 'http://127.0.0.1:9/v1/chat/completions'],
    ['path-v1', 'http://127.0.0.1:9/api/v1', 'http://127.0.0.1:9/api/v1/chat/completions'],
    ['host-v1', 'http://v1', 'http://v1/v1/chat/completions'],
  ]) cases.push({
    name: `custom-model/base-url/${form}`,
    contract: 'router.custom-base-url', compare: 'requests',
    command: { operation: 'responses.create', credentials, customModels: [{ model: 'fixture-local', protocol: 'openai.chat-completions', baseUrl, upstreamModel: 'wire-model' }], input: { model: 'fixture-local', input: 'Reply ready.', store: false }, fixtures: [nativeFixture(chatCell, false)] },
    check(output) {
      assert.equal(output.ok, true, JSON.stringify(output.error));
      assert.equal(output.requests[0].url, dispatched);
    },
  });
  for (const part of ['input_image', 'input_file']) cases.push({
    name: `custom-model/refuses-media/${part}`,
    contract: 'router.custom-model-media',
    command: { operation: 'responses.create', credentials, customModels: [{ model: 'fixture-local', protocol: 'openai.chat-completions', baseUrl: 'http://127.0.0.1:9' }], input: { model: 'fixture-local', store: false, input: [{ type: 'message', role: 'user', content: [{ type: part, source: { type: 'url', url: 'https://fixture.invalid/attachment', mediaType: part === 'input_file' ? 'application/pdf' : 'image/png' } }] }] }, fixtures: [] },
    check(output) {
      assert.equal(output.ok, false, 'a custom model declares no media input');
      assert.equal(output.requests.length, 0, 'the refusal precedes dispatch');
    },
  });
  // Unknown models retain a typed lookup failure on both the native and orchestration paths.
  for (const operation of ['native.responses.parse', 'tools.run']) cases.push({
    name: `unknown-model/${operation}`,
    contract: 'router.unknown-model-kind',
    command: { operation, credentials, customModels: [{ model: 'fixture-local', protocol: 'openai.chat-completions', baseUrl: 'http://127.0.0.1:9' }], input: { model: 'fixture-not-served', ...(operation === 'native.responses.parse' ? { input: 'Reply ready.' } : { prompt: 'Reply ready.' }) }, fixtures: [] },
    check(output) {
      assert.equal(output.ok, false, 'the model is not served');
      assert.equal(output.error.kind, 'NotFound');
      assert.equal(output.requests.length, 0);
    },
  });
  // Discovery order is part of what a caller sees: Groups, ModelGroups, then custom models as declared.
  cases.push({
    name: 'models/order',
    contract: 'router.models-order',
    command: { operation: 'models', credentials, customModels: [{ model: 'fixture-zz', protocol: 'openai.chat-completions', baseUrl: 'http://127.0.0.1:9' }, { model: 'fixture-aa', protocol: 'openai.chat-completions', baseUrl: 'http://127.0.0.1:9' }], input: {}, fixtures: [] },
    check(output) {
      assert.equal(output.ok, true, JSON.stringify(output.error));
      assert.deepEqual(output.result.slice(-2), ['fixture-zz', 'fixture-aa']);
    },
  });
  // A refused credential or account is the operator's to fix, so another member may serve.
  const chatMember = (id) => cells.find((candidate) => candidate.deploymentId === id)?.dialect === 'openai.chat-completions';
  const failover = authority.deploymentGroups.find((group) => group.enabled && group.clientDialectId === 'openai.chat-completions' && group.deploymentIds.length > 1
    && group.deploymentIds.every(chatMember) && group.routing.withinGroupRetryableFailureClasses?.includes('provider-unavailable'));
  assert.ok(failover, 'the installed catalogue supplies a multi-member Chat group');
  // These cases reach only this Group, so they carry only it and what it depends on.
  const failoverAuthority = retainAuthorityClosure(authority, [failover.groupId]);
  const failoverInputAuthority = closureInputAuthority('group-dependency-closure', authority, failoverAuthority);
  for (const status of [401, 403, 402, 412]) cases.push({
    name: `credential-failover/${status}`,
    contract: 'router.credential-failover',
    inputAuthority: failoverInputAuthority,
    command: { authority: failoverAuthority, credentials, operation: 'responses.create', input: { model: failover.publicModelId, input: 'Reply ready.', store: false }, fixtures: [{ status, json: { error: { message: 'refused' } } }, nativeFixture(chatCell, false)] },
    check(output) {
      assert.equal(output.ok, true, JSON.stringify(output.error));
      assert.equal(output.requests.length, 2, 'the refused member gives way to the next');
    },
  });
  // One timeout covers the whole public call. Each delay fits inside the budget
  // alone, so a budget that restarts per attempt or per step would succeed.
  const budget = { timeoutMs: 2000 };
  const slow = { delayMs: 1200 };
  const expired = (output) => {
    assert.equal(output.ok, false, 'the call outlived its budget');
    assert.deepEqual([output.error.kind, output.error.subkind], ['Network', 'Timeout']);
  };
  const unavailable = { ...slow, status: 503, json: { error: { message: 'unavailable', type: 'server_error' } } };
  for (const operation of ['responses.create', 'responses.stream', 'chat.create', 'chat.stream']) cases.push({
    name: `call-timeout/spans-fallback/${operation}`,
    contract: 'router.call-timeout',
    inputAuthority: failoverInputAuthority,
    command: { ...budget, authority: failoverAuthority, credentials, operation, input: operation.startsWith('chat.') ? { model: failover.publicModelId, messages: [{ role: 'user', content: 'Reply ready.' }] } : { model: failover.publicModelId, input: 'Reply ready.', store: false },
      fixtures: [unavailable, { ...nativeFixture(chatCell, operation.endsWith('.stream')), ...slow }, nativeFixture(chatCell, operation.endsWith('.stream'))] },
    check(output) {
      expired(output);
      assert.equal(output.requests.length, 2, 'the fallback ran on what was left of the budget, and nothing ran after it');
    },
  });
  // A budget spent on one attempt leaves nothing to try another member with.
  for (const operation of ['responses.create', 'responses.stream']) cases.push({
    name: `call-timeout/ends-fallback/${operation}`,
    contract: 'router.call-timeout',
    inputAuthority: failoverInputAuthority,
    command: { timeoutMs: 500, authority: failoverAuthority, credentials, operation, input: { model: failover.publicModelId, input: 'Reply ready.', store: false },
      fixtures: [{ ...nativeFixture(chatCell, operation.endsWith('.stream')), delayMs: 30_000 }, nativeFixture(chatCell, operation.endsWith('.stream'))] },
    check(output) {
      expired(output);
      assert.equal(output.requests.length, 1);
      assert.equal(output.lifecycle.filter(({ stage }) => stage === 'pre-submit').length, 1, 'no member is tried once the budget is gone');
    },
  });
  // The budget still applies once a stream has committed output.
  const stalled = nativeFixture(chatCell, true);
  cases.push({
    name: 'call-timeout/spans-committed-stream',
    contract: 'router.call-timeout',
    inputAuthority: failoverInputAuthority,
    command: { timeoutMs: 500, authority: failoverAuthority, credentials, operation: 'responses.stream', input: { model: failover.publicModelId, input: 'Reply ready.', store: false },
      fixtures: [{ ...stalled, stallAtByte: Buffer.byteLength(stalled.text.split(/(?<=\n\n)/)[0]), stallMs: 30_000 }, nativeFixture(chatCell, true)] },
    check(output) {
      expired(output);
      assert.equal(output.requests.length, 1, 'committed output never retries');
      assert.ok(output.lifecycle.some(({ stage }) => stage === 'chunk'), 'output was delivered before the budget ran out');
      assert.ok(!output.lifecycle.some(({ stage }) => stage === 'completion'), 'an expired stream has not completed');
    },
  });
  // A helper's model calls share the budget of the call that started them.
  cases.push({
    name: 'call-timeout/spans-run-steps/tools.run',
    contract: 'router.call-timeout',
    inputAuthority: failoverInputAuthority,
    warmup: { authority: failoverAuthority, credentials, operation: 'tools.run', input: { model: failover.publicModelId, prompt: 'Reply ready.', maxOutputTokens: 17 },
      fixtures: [toolFixture(chatCell, false), nativeFixture(chatCell, false)] },
    command: { ...budget, authority: failoverAuthority, credentials, operation: 'tools.run', input: { model: failover.publicModelId, prompt: 'Reply ready.', maxOutputTokens: 17 },
      fixtures: [{ ...toolFixture(chatCell, false), ...slow }, { ...nativeFixture(chatCell, false), ...slow }] },
    check(output) {
      expired(output);
      assert.equal(output.requests.length, 2);
      assert.equal(output.toolExecutions, 1, 'the first step finished inside the budget');
    },
  });
  cases.push({
    name: 'call-timeout/spans-run-steps/tools.stream',
    contract: 'router.call-timeout', compare: 'requests',
    inputAuthority: failoverInputAuthority,
    warmup: { authority: failoverAuthority, credentials, operation: 'tools.stream', input: { model: failover.publicModelId, prompt: 'Reply ready.', maxOutputTokens: 17 },
      fixtures: [toolFixture(chatCell, true), nativeFixture(chatCell, true)] },
    command: { ...budget, authority: failoverAuthority, credentials, operation: 'tools.stream', input: { model: failover.publicModelId, prompt: 'Reply ready.', maxOutputTokens: 17 },
      fixtures: [{ ...toolFixture(chatCell, true), ...slow }, { ...nativeFixture(chatCell, true), ...slow }] },
    check(output) {
      assert.equal(output.ok, true, JSON.stringify(output.error));
      const terminal = output.result.filter(({ type }) => ['run.completed', 'run.failed', 'run.cancelled'].includes(type));
      assert.deepEqual(terminal.map(({ type }) => type), ['run.failed'], 'running out of budget is not a cancellation');
      assert.deepEqual([terminal[0].error.kind, terminal[0].error.subkind], ['Network', 'Timeout']);
      assert.equal(output.requests.length, 2);
      assert.equal(output.toolExecutions, 1, 'the first step finished inside the budget');
    },
  });
  // A tool that outlives the budget ends the run: no further tool starts, and
  // the run fails even with no model call left to notice.
  const toolTurn = (streamed, count) => {
    const fixture = toolFixture(chatCell, streamed);
    const second = { id: 'call_fixture_2', type: 'function', function: { name: 'lookup', arguments: '{"key":"λ"}' } };
    if (count === 1) return fixture;
    if (!streamed) {
      fixture.json.choices[0].message.tool_calls.push(second);
      return fixture;
    }
    const event = JSON.parse(fixture.text.split('\n')[0].slice('data: '.length));
    event.choices[0].delta.tool_calls.push({ index: 1, ...second });
    return { ...fixture, text: `data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n` };
  };
  for (const [label, count] of [['last-tool', 1], ['next-tool', 2]]) {
    // Only the fixture tool advances time; preparing its turn cannot spend the budget.
    const lateTool = { manualClock: true, timeoutMs: 500, authority: failoverAuthority, credentials, input: { model: failover.publicModelId, prompt: 'Reply ready.', maxOutputTokens: 17, maxSteps: 1, toolDelayMs: 1000 } };
    cases.push({
      name: `call-timeout/ends-run-after-tool/${label}/tools.run`,
      contract: 'router.call-timeout',
      inputAuthority: failoverInputAuthority,
      command: { ...lateTool, operation: 'tools.run', fixtures: [toolTurn(false, count)] },
      check(output) {
        expired(output);
        assert.equal(output.requests.length, 1);
        assert.equal(output.toolExecutions, 1, 'the running tool is not interrupted, and no other starts');
      },
    });
    cases.push({
      name: `call-timeout/ends-run-after-tool/${label}/tools.stream`,
      contract: 'router.call-timeout', compare: 'requests',
      inputAuthority: failoverInputAuthority,
      command: { ...lateTool, operation: 'tools.stream', fixtures: [toolTurn(true, count)] },
      check(output) {
        assert.equal(output.ok, true, JSON.stringify(output.error));
        const terminal = output.result.filter(({ type }) => ['run.completed', 'run.failed', 'run.cancelled'].includes(type));
        assert.deepEqual(terminal.map(({ type }) => type), ['run.failed']);
        assert.deepEqual([terminal[0].error.kind, terminal[0].error.subkind], ['Network', 'Timeout']);
        assert.equal(output.requests.length, 1);
        assert.equal(output.toolExecutions, 1, 'the running tool is not interrupted, and no other starts');
      },
    });
  }
  cases.push({
    name: 'call-timeout/spans-parse',
    contract: 'router.call-timeout',
    command: { timeoutMs: 500, authority, credentials, operation: 'native.responses.parse', input: { model: parseCell.responsesAlias, input: 'Reply ready.', max_output_tokens: 17, store: false },
      fixtures: [{ ...nativeFixture(parseCell, false), delayMs: 30_000 }] },
    check(output) {
      expired(output);
      assert.equal(output.requests.length, 1);
    },
  });
  cases.push({
    name: 'call-timeout/spans-preparation',
    contract: 'router.call-timeout',
    inputAuthority: failoverInputAuthority,
    command: { timeoutMs: 500, authority: failoverAuthority, credentials, operation: 'responses.create', admission: { mode: 'async-accept', delayMs: 30_000 }, input: { model: failover.publicModelId, input: 'Reply ready.', store: false },
      fixtures: [nativeFixture(chatCell, false)] },
    check(output) {
      expired(output);
      assert.equal(output.requests.length, 0, 'the budget ran out during admission');
    },
  });
  cases.push({
    name: 'call-timeout/within-budget',
    contract: 'router.call-timeout',
    inputAuthority: failoverInputAuthority,
    command: { timeoutMs: 30_000, authority: failoverAuthority, credentials, operation: 'responses.create', input: { model: failover.publicModelId, input: 'Reply ready.', store: false },
      fixtures: [{ ...unavailable, delayMs: 5 }, { ...nativeFixture(chatCell, false), delayMs: 5 }] },
    check(output) {
      assert.equal(output.ok, true, JSON.stringify(output.error));
      assert.equal(output.requests.length, 2);
    },
  });
  cases.push({
    name: 'unknown-model/no-ready-credential',
    contract: 'router.unknown-model-kind',
    inputAuthority: failoverInputAuthority,
    command: { authority: failoverAuthority, credentials: {}, operation: 'responses.create', input: { model: failover.publicModelId, input: 'Reply ready.', store: false }, fixtures: [] },
    check(output) {
      assert.equal(output.ok, false, 'no deployment has a credential');
      assert.equal(output.error.kind, 'NotFound');
      assert.equal(output.requests.length, 0);
    },
  });

  // Each case requests and calls with either policy, so only a Group admitting both can serve it,
  // and the default modes covered are those such Groups carry (a strict-only Group defaults to strict
  // and refuses best effort: there is no precedence to prove on it).
  const admitsBoth = (group) => ['strict', 'best_effort'].every((policy) => singleWireOperation(group).fidelityAdmission.requestModes.includes(policy));
  const chatGroups = cells.filter((cell) => cell.dialect === 'openai.chat-completions')
    .map((cell) => authority.deploymentGroups.find((group) => group.publicModelId === cell.alias && group.clientDialectId === cell.dialect))
    .filter((group) => group?.enabled && admitsBoth(group));
  for (const defaultMode of new Set(chatGroups.map((group) => singleWireOperation(group).fidelityAdmission.defaultMode))) {
    const { cell, group } = target(authority, cells, (group) => singleWireOperation(group).fidelityAdmission.defaultMode === defaultMode && admitsBoth(group));
    const scope = singletonScope(authority, cell);
    for (const operation of ['responses.create', 'responses.stream']) {
      for (const requested of [undefined, 'strict', 'best_effort']) for (const called of [undefined, 'strict', 'best_effort']) {
        const expected = requested === 'strict' || called === 'strict' ? 'strict' : called ?? requested ?? defaultMode;
        const streamed = operation.endsWith('.stream');
        cases.push({
          name: `fidelity/${defaultMode}/${operation}/${requested ?? 'omitted'}/${called ?? 'omitted'}`,
          contract: 'router.fidelity-precedence',
          inputAuthority: scope.inputAuthority,
          command: { authority: scope.authority, credentials, operation, observeFidelity: true,
            ...(called === undefined ? {} : { fidelity: called }),
            input: { model: cell.alias, input: 'Reply ready.', store: false, ...(requested === undefined ? {} : { fidelity: requested }) },
            fixtures: [nativeFixture(cell, streamed)],
          },
          check(output) {
            assert.equal(output.ok, true, JSON.stringify(output.error));
            assert.equal(output.requests.length, 1);
            assert.equal(output.requests[0].body.model, cell.upstreamModelId);
            assert.equal(output.decisions.length, 1, 'one accepted candidate is observed');
            assert.equal(output.decisions[0].policy, expected, 'strict from either caller source wins');
            assert.equal(streamed ? streamText(output.result) : responseText(output.result), 'ready λ');
            if (streamed) assert.equal(output.result.filter((event) => event.type === 'response.completed').length, 1);
          },
        });
      }
    }
  }

  const { cell } = target(authority, cells, (group) => {
    const schema = singleWireOperation(group).effectiveBehaviorBindings.find((binding) => authority.behaviorContractDefinitions.some((definition) => definition.behaviorContractId === binding.behaviorContractId && definition.capabilityId === 'output.json-schema'));
    return group.capabilities.includes('tools.function-roundtrip')
      && ['strict', 'best_effort'].every((policy) => singleWireOperation(group).fidelityAdmission.requestModes.includes(policy))
      && !singleWireOperation(group).fidelityAdmission.degradationDecisions.some((rule) => rule.degradationId === 'pin-reasoning-effort-none-with-tools')
      && schema?.parameterBindings.some((binding) => authority.parameterDomainDefinitions.some((domain) => domain.parameterDomainId === binding.parameterDomainId && domain.parameterId === 'control.honoring' && domain.domain.values?.includes('EXACT')));
  });
  for (const operation of ['native.responses.parse', 'tools.run', 'tools.stream']) {
    const parse = operation === 'native.responses.parse';
    const served = parse ? parseCell : cell;
    const helperScope = singletonScope(authority, served);
    for (const mode of ['accept', 'async-accept', 'restated', 'raise-strict', 'veto', 'retryable-veto', 'weaken']) {
      const rejected = ['veto', 'retryable-veto', 'weaken'].includes(mode);
      const streamed = operation === 'tools.stream';
      cases.push({
        name: `helper-admission/${operation}/${mode}`,
        contract: 'helpers.caller-admission',
        dialect: served.dialect, inputAuthority: helperScope.inputAuthority,
        command: { authority: helperScope.authority, credentials, operation, observeFidelity: true, fidelity: mode === 'raise-strict' ? 'best_effort' : 'strict',
          admission: { mode: mode === 'retryable-veto' ? 'veto' : mode, retryableVeto: mode === 'retryable-veto' },
          input: parse ? { model: served.responsesAlias, input: 'Reply ready.', max_output_tokens: 128, store: false }
            : { model: served.alias, prompt: 'Reply ready.', maxOutputTokens: 128 },
          fixtures: [nativeFixture(served, streamed, parse ? '{"ready":true}' : 'ready λ')],
        },
        check(output) {
          assert.equal(output.admissions.length, 1, 'caller admission sees one complete candidate');
          assert.equal(output.admissions[0].dispatches, 0, 'admission precedes upstream work');
          assert.equal(output.toolExecutions, 0, 'no fixture tool is invoked');
          if (rejected) {
            const error = failure(output);
            assert.ok(error, 'veto or weakened decision terminates the call');
            assert.equal(output.requests.length, 0, 'no dispatch after a caller veto');
            if (mode !== 'weaken') assert.equal(error.message, 'fixture admission veto');
            else { assert.equal(error.kind, 'Configuration'); assert.equal(error.subkind, 'InvalidConfig'); }
          } else {
            assert.equal(output.ok, true, JSON.stringify(output.error));
            assert.equal(output.requests.length, 1);
            assert.equal(output.requests[0].body.model, served.upstreamModelId);
            assert.equal(parse ? output.decisions[0]?.policy : finalResponse(output, operation).fidelity.policy, 'strict');
            if (mode === 'async-accept') assert.equal(output.admissions[0].dispatchesBeforeResolve, 0, 'pending admission holds transport');
            if (parse) assertParsedAnswer(output.result);
          }
        },
      });
    }
  }

  for (const operation of ['tools.run', 'tools.stream']) for (const vetoAt of [undefined, 2, 3]) {
    const streamed = operation === 'tools.stream';
    cases.push({
      name: `run-admission/${operation}/${vetoAt === undefined ? 'completed' : `veto-step-${vetoAt}`}`,
      contract: 'helpers.every-tool-and-schema-step',
      command: { authority, credentials, operation, fidelity: 'strict', admission: { mode: vetoAt === undefined ? 'async-accept' : 'veto', vetoAt, retryableVeto: true },
        input: { model: cell.alias, prompt: 'Look up λ, then return ready true.', maxOutputTokens: 128, finalSchema: true },
        fixtures: [toolFixture(cell, streamed), nativeFixture(cell, streamed, 'fixture answer'), nativeFixture(cell, streamed, '{"ready":true}')],
      },
      check(output) {
        assert.equal(output.admissions.length, vetoAt ?? 3, 'each model generation is admitted, including final schema');
        assert.deepEqual(output.admissions.map((item) => item.dispatches), Array.from({ length: vetoAt ?? 3 }, (_, index) => index));
        assert.equal(output.requests.length, vetoAt === undefined ? 3 : vetoAt - 1);
        assert.equal(output.toolExecutions, 1, 'the emitted lookup callback executes exactly once');
        assert.deepEqual(output.requests[0].body.tools[0].function.parameters.properties.key, { type: 'string' });
        if (vetoAt !== undefined) assert.equal(failure(output)?.message, 'fixture admission veto');
        else {
          const result = operation === 'tools.run' ? output.result : output.result.find((event) => event.type === 'run.completed').result;
          assert.deepEqual(result.output, { ready: true });
          assert.equal(result.finalResponse.fidelity.policy, 'strict');
          assert.equal(output.requests[2].body.tools, undefined, 'schema finalization cannot execute a tool');
          assert.equal(output.requests[2].body.response_format.type, 'json_schema');
        }
      },
    });
  }

  for (const operation of ['chat.stream', 'tools.stream']) cases.push({
    name: `stream-options/${operation}/without-usage`,
    contract: 'helpers.typed-stream-options',
    command: { authority, credentials, operation, fidelity: 'strict',
      input: { model: cell.alias, streamOptions: { includeUsage: false }, ...(operation === 'chat.stream' ? { messages: [{ role: 'user', content: 'Reply ready.' }] } : { prompt: 'Look up λ.', maxOutputTokens: 128 }) },
      fixtures: operation === 'chat.stream' ? [nativeFixture(cell, true)] : [toolFixture(cell, true), nativeFixture(cell, true)],
    },
    check(output) {
      assert.equal(output.ok, true, JSON.stringify(output.error));
      assert.equal(output.requests.length, operation === 'chat.stream' ? 1 : 2);
      assert.ok(output.requests.every((request) => request.body.stream === true && request.body.stream_options?.include_usage !== true), 'each streamed generation preserves the caller usage control');
      if (operation === 'tools.stream') {
        assert.equal(output.toolExecutions, 1);
        assert.equal(finalResponse(output, operation).text, 'ready λ');
      } else assert.equal(output.result.map((delta) => delta.text ?? '').join(''), 'ready λ');
    },
  });

  // An installed best-effort Chat Group over Responses, on one slot-free member, that drops a seed its wire cannot carry.
  const seeded = authority.deploymentGroups.find((group) => group.enabled && group.clientDialectId === 'openai.chat-completions'
    && singleWireOperation(group).providerDialectId === 'openai.responses' && group.deploymentIds.length === 1
    && singleWireOperation(group).fidelityAdmission.defaultMode === 'best_effort'
    && singleWireOperation(group).fidelityAdmission.degradationDecisions.some((rule) => rule.degradationId === 'drop-unsupported-seed')
    && cells.some((cell) => cell.deploymentId === group.deploymentIds[0] && cell.dialect === 'openai.responses' && cell.slots === undefined));
  assert.ok(seeded, 'installed authority lacks a best-effort Chat Group over Responses that drops a seed');
  const seedCell = cells.find((cell) => cell.deploymentId === seeded.deploymentIds[0] && cell.dialect === 'openai.responses');
  const seededInput = { model: seeded.publicModelId, prompt: 'Reply ready.', maxOutputTokens: 128, seed: 7 };
  for (const operation of ['tools.run', 'tools.stream']) for (const mode of ['accept', 'mutate', 'restated', 'erase-losses', 'raise-strict']) cases.push({
    name: `lossy-admission/${operation}/${mode}`,
    contract: 'helpers.admission-decision-integrity', dialect: seedCell.dialect,
    command: { authority, credentials, operation, fidelity: 'best_effort', admission: { mode },
      input: seededInput, fixtures: [nativeFixture(seedCell, operation === 'tools.stream')],
    },
    check(output) {
      assert.equal(output.admissions.length, 1);
      assert.ok(output.admissions[0].decision.degradations.some((degradation) => degradation.path === '$.seed'), 'fixture exercises the reviewed seed loss');
      if (['erase-losses', 'raise-strict'].includes(mode)) {
        assert.equal(output.requests.length, 0, 'changed facts and strict promotion with losses are refused');
        assert.ok(failure(output));
        assert.equal(failure(output).kind, mode === 'erase-losses' ? 'Configuration' : 'FidelityError');
      } else {
        assert.equal(output.ok, true, JSON.stringify(output.error));
        assert.equal(output.requests.length, 1);
        assert.equal(output.requests[0].body.seed, undefined, 'the dropped seed never reaches the provider');
        assert.deepEqual(finalResponse(output, operation).fidelity.degradations, output.admissions[0].decision.degradations, 'callback mutation never clears retained losses');
      }
    },
  });
  for (const operation of ['tools.run', 'tools.stream']) cases.push({
    name: `lossy-admission/${operation}/strict`,
    contract: 'helpers.admission-decision-integrity', dialect: seedCell.dialect,
    command: { authority, credentials, operation, fidelity: 'strict', input: seededInput, fixtures: [nativeFixture(seedCell, operation === 'tools.stream')] },
    check(output) {
      assert.equal(output.requests.length, 0, 'a strict caller is refused the seed loss before dispatch');
      assert.equal(failure(output)?.kind, 'FidelityError');
    },
  });

  const capabilities = (cell) => authority.deploymentGroups.find((group) => group.publicModelId === cell.alias).capabilities;
  for (const host of facts.openAiCompatibleHosts) for (const [medium, shape] of Object.entries(host.mediaInput ?? {})) {
    const mediaCell = cells.find((candidate) => candidate.providerId === host.providerId && candidate.dialect === 'openai.chat-completions' && capabilities(candidate).includes(`input.${medium}`));
    assert.ok(mediaCell, `reviewed ${host.providerId}/${medium} convention requires a deployment grant`);
    for (const fileCarrier of [false, true]) {
      const mime = medium === 'audio' ? 'audio/wav' : 'video/mp4';
      const dataUrl = `data:${mime};base64,AQID`;
      const expected = {
        'input-audio': { type: 'input_audio', input_audio: { data: 'AQID', format: 'wav' } },
        'input-audio-data-url': { type: 'input_audio', input_audio: { data: dataUrl } },
        'audio-url': { type: 'audio_url', audio_url: { url: dataUrl } },
        'video-url': { type: 'video_url', video_url: { url: dataUrl } },
      }[shape];
      assert.ok(expected, `unhandled reviewed convention ${shape}`);
      cases.push({
        name: `media/${host.providerId}/${medium}/${fileCarrier ? 'mime-classified-file' : 'typed-part'}`,
        contract: 'media.reviewed-host-carrier',
        command: { authority, credentials, operation: 'responses.create', fidelity: 'strict',
          input: { model: mediaCell.alias, store: false, input: [{ type: 'message', role: 'user', content: [{ type: fileCarrier ? 'input_file' : `input_${medium}`, source: { type: 'base64', mediaType: mime, data: 'AQID' } }] }] },
          fixtures: [nativeFixture(mediaCell, false)],
        },
        check(output) {
          assert.equal(output.ok, true, JSON.stringify(output.error));
          assert.equal(output.requests.length, 1);
          assert.equal(output.requests[0].body.model, mediaCell.upstreamModelId);
          assert.deepEqual(output.requests[0].body.messages[0].content, [expected]);
          assert.equal(responseText(output.result), 'ready λ');
        },
      });
    }
  }

  // Data URLs carry inline bytes. Treating them as fileUri changes both
  // network behavior and provider access, even when the MIME type is the same.
  const google = cells.find((candidate) => candidate.dialect === 'google.generate-content' && capabilities(candidate).includes('input.image'));
  assert.ok(google);
  for (const operation of ['responses.create', 'responses.stream']) cases.push({
    name: `media/data-url/${operation}`,
    contract: 'media.inline-data-url', dialect: google.dialect,
    command: { authority, credentials, operation, fidelity: 'strict',
      input: { model: google.referenceAlias ?? google.alias, store: false, input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', source: { type: 'url', url: 'data:image/png;base64,AQID' } }] }] },
      fixtures: [nativeFixture(google, operation.endsWith('.stream'))],
    },
    check(output) {
      assert.equal(output.ok, true, JSON.stringify(output.error));
      assert.equal(output.requests.length, 1);
      assert.deepEqual(output.requests[0].body.contents[0].parts, [{ inlineData: { mimeType: 'image/png', data: 'AQID' } }]);
    },
  });

  // Only a base64 data URL is inline bytes; anything else is the URL it says it is.
  const responsesImage = cells.find((candidate) => candidate.dialect === 'openai.responses' && capabilities(candidate).includes('input.image'));
  assert.ok(responsesImage);
  cases.push({
    name: 'media/malformed-data-url',
    contract: 'media.inline-data-url', dialect: responsesImage.dialect,
    command: { authority, credentials, operation: 'responses.create', fidelity: 'strict',
      input: { model: responsesImage.referenceAlias ?? responsesImage.alias, store: false, input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', source: { type: 'url', url: 'data:image/png,AQID' } }] }] },
      fixtures: [nativeFixture(responsesImage, false)],
    },
    check(output) {
      assert.equal(output.ok, true, JSON.stringify(output.error));
      assert.equal(output.requests.length, 1);
      assert.ok(JSON.stringify(output.requests[0].body).includes('data:image/png,AQID'), 'the source stays a URL');
    },
  });

  const fileFamilies = new Map();
  for (const candidate of cells) {
    if (!capabilities(candidate).includes('input.file')) continue;
    if (candidate.dialect === 'anthropic.messages' || candidate.dialect === 'openai.responses' || (candidate.providerId === 'openai' && candidate.dialect === 'openai.chat-completions')) fileFamilies.set(`${candidate.providerId}/${candidate.dialect}`, candidate);
  }
  assert.ok(fileFamilies.size > 0);
  for (const [family, selected] of fileFamilies) for (const owned of [true, false]) {
    const reference = { type: 'file_id', fileId: 'file_fixture', provider: owned ? selected.providerId : 'fixture-foreign-owner', mediaType: 'application/pdf' };
    cases.push({
      name: `files/${family}/${owned ? 'owned' : 'foreign'}`,
      contract: 'files.provider-custody', dialect: selected.dialect,
      command: { authority, credentials, operation: 'responses.create', fidelity: 'strict',
        input: { model: selected.referenceAlias ?? selected.alias, store: false, maxOutputTokens: 128, input: [{ type: 'message', role: 'user', content: [{ type: 'input_file', source: reference }] }] },
        fixtures: [nativeFixture(selected, false)],
      },
      check(output) {
        if (!owned) {
          assert.equal(output.ok, false, 'foreign uploaded files must not cross provider accounts');
          assert.equal(output.requests.length, 0);
          assert.equal(output.error.kind, 'FidelityError');
          assert.equal(output.error.phase, 'request');
          assert.ok(output.error.issues.some((issue) => /file_reference/u.test(issue.code)), 'typed file-reference finding is preserved');
          assert.ok(output.error.issues.every((issue) => issue.relatedPaths === undefined), 'a single reference has no related-path field');
          return;
        }
        assert.equal(output.ok, true, JSON.stringify(output.error));
        assert.equal(output.requests.length, 1);
        const sent = output.requests[0];
        assert.equal(sent.body.model, selected.upstreamModelId);
        if (selected.dialect === 'anthropic.messages') {
          assert.deepEqual(sent.body.messages[0].content, [{ type: 'document', source: { type: 'file', file_id: 'file_fixture' } }]);
          assert.ok(sent.headers['anthropic-beta'].split(',').includes('files-api-2025-04-14'));
        } else if (selected.dialect === 'openai.chat-completions') assert.deepEqual(sent.body.messages[0].content, [{ type: 'file', file: { file_id: 'file_fixture' } }]);
        else assert.deepEqual(sent.body.input[0].content, [{ type: 'input_file', file_id: 'file_fixture' }]);
      },
    });
  }
  const cached = cells.find((candidate) => candidate.dialect === 'openai.responses' && capabilities(candidate).includes('conversation.explicit-cache-breakpoints'));
  assert.ok(cached, 'installed authority must expose its reviewed explicit-cache contract');
  const marker = { type: 'prompt_cache_breakpoint' };
  const cachedText = (index) => ({ type: 'input_text', text: `cached text ${index}`, promptCacheBreakpoint: marker });
  const cachedInput = { model: cached.alias, input: [{ type: 'message', role: 'user', content: [cachedText(0)] }], store: false, maxOutputTokens: 128, promptCache: { mode: 'explicit', ttl: '30m' } };
  const cacheVariants = [
    ['four-text-markers', { input: [{ type: 'message', role: 'user', content: Array.from({ length: 4 }, (_, index) => cachedText(index)) }] }, true],
    ['function-output', { input: [
      { type: 'function_call', callId: 'call_fixture', callIdSource: 'provider', assistantMessageId: 'message_fixture', name: 'lookup', arguments: '{}', status: 'completed' },
      { type: 'function_call_output', callId: 'call_fixture', output: [cachedText(0)] },
    ], tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }] }, true],
    ['message-image', { input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', source: { type: 'url', url: 'https://example.invalid/image.png' }, promptCacheBreakpoint: marker }] }] }, true],
    ['too-many', { input: [{ type: 'message', role: 'user', content: Array.from({ length: 5 }, (_, index) => cachedText(index)) }] }, false],
    ['per-part-ttl', { input: [{ type: 'message', role: 'user', content: [{ ...cachedText(0), promptCacheBreakpoint: { ...marker, ttl: '30m' } }] }] }, false],
    ['wrong-request-ttl', { promptCache: { mode: 'explicit', ttl: '1h' } }, false],
    ['missing-request-policy', { promptCache: null }, false],
    ['function-image-placement', { input: [{ type: 'function_call_output', callId: 'call_fixture', output: [{ type: 'input_image', source: { type: 'url', url: 'https://example.invalid/image.png' }, promptCacheBreakpoint: marker }] }] }, false],
    ['raw-extension', { extensions: { 'openai.responses': { prompt_cache_breakpoint: { mode: 'explicit' } } } }, false],
    ['raw-extension-without-markers', { input: 'Reply ready.', extensions: { 'openai.responses': { prompt_cache_options: { mode: 'explicit', ttl: '30m' } } } }, false],
  ];
  for (const operation of ['responses.create', 'responses.stream']) for (const [variant, changes, admitted] of cacheVariants) {
    cases.push({
      name: `explicit-cache/${operation}/${variant}`, contract: 'cache.compiled-native-authority', dialect: cached.dialect,
      command: { authority, credentials, operation, fidelity: 'strict', input: { ...cachedInput, ...changes }, fixtures: [nativeFixture(cached, operation.endsWith('.stream'))] },
      check(output) {
        assert.equal(output.ok, admitted, JSON.stringify(output.error));
        assert.equal(output.requests.length, admitted ? 1 : 0, 'unadmitted cache controls refuse before dispatch');
        if (admitted) {
          const sent = output.requests[0].body;
          assert.equal(sent.prompt_cache_options.mode, 'explicit');
          assert.equal(sent.prompt_cache_options.ttl, '30m');
          const parts = variant === 'function-output' ? sent.input[1].output : sent.input[0].content;
          assert.ok(parts.length > 0);
          assert.ok(parts.every((part) => part.prompt_cache_breakpoint?.mode === 'explicit'));
        } else {
          assert.equal(output.error.kind, 'FidelityError');
          assert.equal(output.error.phase, 'request', 'cache refusal is a request decision');
          assert.ok(output.error.issues.some((issue) => issue.fidelity === 'unsupported'));
        }
      },
    });
  }
  cases.push({
    name: 'explicit-cache/ordinary-provider-refuses', contract: 'cache.compiled-native-authority', dialect: cached.dialect,
    command: { credentials, operation: 'responses.create', fidelity: 'strict', coreProvider: { providerId: cached.providerId, dialect: cached.dialect, model: cached.upstreamModelId, origin: cached.providerApiOrigin, credential: cached.credential }, input: cachedInput, fixtures: [nativeFixture(cached, false)] },
    check(output) { assert.equal(output.ok, false); assert.equal(output.requests.length, 0, 'ordinary provider construction has no compiled breakpoint authority'); },
  });
  const nestedCacheTool = { type: 'namespace', config: { name: 'fixture_space', description: 'Fixture namespace.', tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} }, promptCacheBreakpoint: marker }] } };
  for (const placement of ['provider-namespace', 'compiled-namespace', 'additional-tools', 'additional-tools-best-effort']) cases.push({
    name: `nested-cache/${placement}`, contract: 'cache.nested-foreign-marker', dialect: cached.dialect,
    command: { authority, credentials, operation: 'responses.create', fidelity: placement.endsWith('best-effort') ? 'best_effort' : 'strict',
      ...(placement !== 'provider-namespace' ? {} : { coreProvider: { providerId: cached.providerId, dialect: cached.dialect, model: cached.upstreamModelId, origin: cached.providerApiOrigin, credential: cached.credential } }),
      input: { model: cached.alias, store: false, ...(placement.startsWith('additional-tools') ? { input: [{ type: 'additional_tools', role: 'developer', tools: [nestedCacheTool] }] } : { input: 'Reply ready.', tools: [nestedCacheTool] }) }, fixtures: [nativeFixture(cached, false)] },
    check(output) {
      assert.equal(output.ok, false, 'admission cannot silently omit a nested cache marker');
      assert.equal(output.requests.length, 0);
      assert.equal(output.error.kind, 'FidelityError');
      assert.equal(output.error.phase, 'request');
    },
  });

  // A provider's own rows run on each dialect it serves natively; a compatible row on the OpenAI-compatible Chat wire.
  const nativeDialects = (provider) => [...new Set(cells.filter((cell) => cell.providerId === provider).map((cell) => cell.dialect))].sort();
  for (const row of protocolHttpErrors) {
    const compatible = row.provider.startsWith('compatible-');
    const dialects = compatible ? ['openai.chat-completions'] : nativeDialects(row.provider);
    assert.ok(dialects.length > 0, 'the installed authority must provide the protocol under test');
    for (const dialect of dialects) {
      const selected = cells.find((cell) => cell.dialect === dialect && (compatible || cell.providerId === row.provider));
      assert.ok(selected, 'the installed authority must provide the protocol under test');
      for (const operation of ['responses.create', 'responses.stream']) cases.push({
        name: `protocol-errors/${row.id}/${dialect}/${operation}`, contract: 'provider.protocol-http-errors', dialect,
        command: { credentials, operation, fidelity: 'strict',
          coreProvider: { providerId: compatible ? row.provider.slice('compatible-'.length) : selected.providerId, dialect, model: selected.upstreamModelId, origin: selected.providerApiOrigin, credential: selected.credential, retries: { maxAttempts: 1 }, ...(compatible ? { factory: 'openai-compatible' } : {}) },
          input: { model: 'fixture-caller-model', input: 'Reply ready.', maxOutputTokens: 128 },
          fixtures: [{ status: row.status, headers: { 'retry-after': '0', 'x-request-id': 'fixture-request', ...row.headers, ...(row.body_text === undefined ? {} : { 'content-type': 'text/plain' }) }, ...(row.body_text === undefined ? { json: { error: row.error } } : { text: row.body_text }) }],
        },
        check(output) {
          assert.equal(output.ok, false);
          assert.equal(output.error.kind, 'Provider');
          assert.equal(output.error.subkind, row.expected, 'native protocol owns HTTP/body error precedence');
          assert.equal(output.error.isCredentialFault, row.credential_fault === true || ['Authentication', 'PermissionDenied'].includes(row.expected), 'the public utility recognizes protocol-authored credential faults');
          assert.equal(output.error.credentialFault === true, row.credential_fault === true, 'only the protocol-authored marker survives');
          if (row.retry_after_ms !== undefined) assert.equal(output.error.retryAfterMs, row.retry_after_ms, 'retry hints belong to the selected wire protocol');
          assert.equal(output.requests.length, 1, 'the public caller-routed one-attempt policy is honored');
        },
      });
    }
  }
  const terminalGoogle = cells.find((cell) => cell.dialect === 'google.generate-content' && cell.behaviorBindings.some((binding) => binding.behaviorContractId.includes('function-roundtrip')));
  assert.ok(terminalGoogle, 'the installed authority must provide the Google tool terminal contract');
  for (const [finishReason, status, reason] of [
    ['MALFORMED_FUNCTION_CALL', 'failed', 'error'],
    ['SAFETY', 'incomplete', 'content_filter'],
    ['MAX_TOKENS', 'incomplete', 'length'],
    ['STOP', 'completed', 'tool_calls'],
  ]) {
    for (const operation of ['responses.create', 'responses.stream']) {
      const content = { role: 'model', parts: [{ functionCall: { name: 'lookup', args: { key: 'qualification' } } }] };
      const base = { responseId: 'fixture-google-terminal', modelVersion: terminalGoogle.upstreamModelId };
      const usageMetadata = { promptTokenCount: 1, candidatesTokenCount: 2, totalTokenCount: 3 };
      const native = { ...base, candidates: [{ index: 0, content, finishReason }], usageMetadata };
      const fixture = operation.endsWith('.stream')
        ? { text: [{ ...base, candidates: [{ index: 0, content }] }, { ...base, candidates: [{ index: 0, finishReason }], usageMetadata }].map((packet) => `data: ${JSON.stringify(packet)}\n\n`).join('') }
        : { json: native };
      cases.push({
        name: `google-tool-terminal/${finishReason}/${operation}`, contract: 'provider.protocol-http-errors', dialect: terminalGoogle.dialect,
        command: { credentials, operation, fidelity: 'strict',
          coreProvider: { providerId: terminalGoogle.providerId, dialect: terminalGoogle.dialect, model: terminalGoogle.upstreamModelId, origin: terminalGoogle.providerApiOrigin, credential: terminalGoogle.credential, retries: { maxAttempts: 1 } },
          input: { model: 'fixture-caller-model', input: 'Use lookup.', tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } }] }, fixtures: [fixture],
        },
        check(output) {
          assert.equal(output.ok, true, JSON.stringify(output.error));
          assert.equal(output.requests.length, 1, 'a native terminal failure cannot restart inference');
          let response;
          if (operation.endsWith('.stream')) {
            const events = output.result.map((event) => event.event ?? event);
            const terminals = events.filter((event) => ['response.completed', 'response.failed', 'response.incomplete'].includes(event.type));
            assert.equal(terminals.length, 1);
            assert.equal(terminals[0].type, `response.${status}`);
            response = terminals[0].response;
          } else response = output.result.responses[0];
          assert.equal(response.status, status);
          assert.deepEqual(response.termination, { reason, nativeReason: finishReason });
          assert.equal(response.model, terminalGoogle.upstreamModelId);
          const call = response.output.find((item) => item.type === 'function_call');
          assert.equal(call?.name, 'lookup');
          assert.deepEqual(JSON.parse(call.arguments), { key: 'qualification' });
        },
      });
    }
  }

  const upstreamModelOf = (id) => cells.find((cell) => cell.deploymentId === id && cell.dialect === 'openai.chat-completions')?.upstreamModelId;
  // The check reads the attempt order from the request bodies' models, so the
  // first two members must send different upstream model ids. Members whose
  // origin needs a tenant slot (an Azure resource, a Bedrock region, which also
  // signs each request) are left out: the retry's fixtures serve a plain origin.
  const slotFree = (id) => authority.deployments.find((deployment) => deployment.deploymentId === id)?.slotResolverRefs === undefined;
  const retryGroup = authority.deploymentGroups.find((group) => group.enabled && group.clientDialectId === 'openai.chat-completions'
    && group.deploymentIds.length >= 2 && group.routing.maxTotalNativeAttempts === 2
    && group.deploymentIds.slice(0, 2).every(slotFree)
    && group.routing.withinGroupRetryableFailureClasses.includes('provider-unavailable')
    && group.deploymentIds.every((id) => cells.some((cell) => cell.deploymentId === id && cell.dialect === 'openai.chat-completions'))
    && upstreamModelOf(group.deploymentIds[0]) !== upstreamModelOf(group.deploymentIds[1]));
  assert.ok(retryGroup, 'the installed authority must provide an authored bounded Chat retry policy');
  const retryAuthority = structuredClone(retainAuthorityClosure(authority, [retryGroup.groupId]));
  const retryAlias = 'fixture-protocol-http-retry';
  retryAuthority.deploymentGroups.find((group) => group.groupId === retryGroup.groupId).publicModelId = retryAlias;
  delete retryAuthority.contentDigest;
  delete retryAuthority.revision;
  const sealedRetryAuthority = sealArtifact('compiled-provider-configuration.v1', retryAuthority);
  validateCompiledAuthority(sealedRetryAuthority);
  const retryMembers = retryGroup.deploymentIds.slice(0, 2).map((id) => cells.find((cell) => cell.deploymentId === id && cell.dialect === 'openai.chat-completions'));
  for (const operation of ['responses.create', 'responses.stream']) cases.push({
    name: `protocol-errors/compiled-retry/${operation}`, contract: 'provider.protocol-http-errors', dialect: 'openai.chat-completions',
    command: { authority: sealedRetryAuthority, credentials, operation, fidelity: 'strict', input: { model: retryAlias, input: 'Reply ready.', store: false, maxOutputTokens: 128 },
      fixtures: [{ status: 503, headers: { 'retry-after': '0', 'x-request-id': 'fixture-request' }, json: { error: { type: 'invalid_request_error', code: 'invalid_request_error', message: 'obvious fixture unavailable' } } }, nativeFixture(retryMembers[1], operation.endsWith('.stream'))],
    },
    check(output) {
      assert.equal(output.ok, true, JSON.stringify(output.error));
      assert.equal(output.requests.length, 2, 'the authored two-attempt budget permits exactly one retry');
      assert.deepEqual(output.requests.map((request) => request.body.model), retryMembers.map((cell) => cell.upstreamModelId));
      const selected = output.lifecycle.filter((event) => event.stage === 'route-select');
      assert.deepEqual(selected.map((event) => event.deploymentId), retryGroup.deploymentIds.slice(0, 2));
      const errors = output.lifecycle.filter((event) => event.stage === 'error');
      assert.equal(errors.length, 1);
      assert.equal(errors[0].error.kind, 'Provider');
      assert.equal(errors[0].error.subkind, 'ServiceUnavailable', 'the first failed attempt is typed before the retry');
      assert.ok(output.lifecycle.indexOf(selected[0]) < output.lifecycle.indexOf(errors[0]) && output.lifecycle.indexOf(errors[0]) < output.lifecycle.indexOf(selected[1]));
      assert.equal(operation.endsWith('.stream') ? streamText(output.result) : responseText(output.result), 'ready λ');
    },
  });

  const domains = new Map(authority.parameterDomainDefinitions.map((domain) => [domain.parameterDomainId, domain.domain]));
  const reasoningControls = [
    ['mode', 'reasoning.mode', ['adaptive', 'manual', 'standard', 'pro', 'fixture-unreviewed-mode']],
    ['effort', 'reasoning.effort', ['low', 'medium', 'high', 'xhigh', 'max']],
    ['summary', 'reasoning.summary', ['auto', 'concise', 'detailed']],
    ['context', 'reasoning.context', ['auto', 'current_turn', 'all_turns']],
    ['budgetTokens', 'reasoning.thinking-budget-tokens', [0, 1, 1024]],
    ['includeThoughts', 'reasoning.include-thoughts', [false, true]],
  ];
  const inDomain = (value, domain) => domain.kind === 'enum' ? domain.values.includes(value)
    : Number.isInteger(value) && value >= domain.minimum && value <= domain.maximum && (value - domain.minimum) % domain.step === 0;
  // A host that exchanges its key for a token first (Claude on Vertex) has no
  // replayed token answer, so a Messages host joining a Claude Group adds no cell.
  for (const cell of cells.filter((candidate) => candidate.dialect === 'anthropic.messages' && candidate.tokenEndpoint === undefined)) {
    const deployment = authority.deployments.find((candidate) => candidate.deploymentId === cell.deploymentId);
    const wire = deployment?.native?.messagesWire;
    assert.ok(wire, 'an installed Messages operation needs its admitted native wire record');
    const group = authority.deploymentGroups.find((candidate) => candidate.publicModelId === cell.alias);
    const refs = singleWireOperation(group).effectiveBehaviorBindings.flatMap((binding) => binding.parameterBindings);
    const effortRefs = refs.filter((ref) => ref.parameterId === 'reasoning.effort');
    const modeRefs = refs.filter((ref) => ref.parameterId === 'reasoning.mode');
    if (effortRefs.length === 0 || modeRefs.length === 0) continue;
    const effort = domains.get(effortRefs[0].parameterDomainId).values.find((value) => typeof value === 'string' && value !== 'none' && effortRefs.every((ref) => inDomain(value, domains.get(ref.parameterDomainId))));
    if (effort === undefined) continue;
    const admitsMode = (mode) => modeRefs.every((ref) => inDomain(mode, domains.get(ref.parameterDomainId)));
    const adaptive = wire.adaptiveThinking === 'accepted' && wire.outputEffort === 'accepted' && admitsMode('adaptive');
    // A model that takes output effort without adaptive thinking (Claude Opus 4.5) carries the effort alone,
    // as output_config.effort, and sends no thinking block.
    const effortOnly = !adaptive && wire.outputEffort === 'accepted';
    assert.ok(adaptive || effortOnly || wire.thinkingBlock === 'accepted' && wire.outputEffort === 'absent', 'a paired Messages reasoning binding needs an executable native carrier');
    const maximum = Math.min(8192, cell.limits.maxOutputTokens ?? 8192);
    const ladder = Object.values(facts.anthropic.manualEffortBudgetTokens);
    const budget = adaptive || effortOnly ? undefined : Math.max(...ladder.filter((value) => value <= Math.min(facts.anthropic.manualEffortBudgetTokens[effort], maximum - 1)));
    assert.ok(adaptive || effortOnly || Number.isFinite(budget), 'manual reasoning needs an admitted budget below the output maximum');
    const approximation = singleWireOperation(group).fidelityAdmission.degradationDecisions.find((rule) => rule.action === 'approximate' && rule.when.canonicalPath === '$.reasoning.effort');
    const policy = approximation === undefined ? 'strict' : 'best_effort';
    assert.ok(singleWireOperation(group).fidelityAdmission.requestModes.includes(policy), 'the reasoning proof must use a declared request mode');
    const scope = singletonScope(authority, cell);
    // A host that serves the model only buffered binds no streaming contract: its stream is
    // refused before dispatch, and its buffered call carries the reasoning proof.
    const streams = deployment.operations.some((operation) => operation.effectiveBehaviorBindings.some(({ behaviorContractId }) => /\.streaming\.v\d+$/u.test(behaviorContractId)));
    if (!streams) cases.push({
      name: `messages-reasoning/${cell.deploymentId}/responses.stream`, contract: 'reasoning.installed-messages-wire', dialect: cell.dialect,
      inputAuthority: scope.inputAuthority,
      command: { authority: scope.authority, credentials, operation: 'responses.stream', fidelity: policy, observeFidelity: true, input: { model: cell.alias, input: 'Reply ready.', store: false, maxOutputTokens: maximum, reasoning: { effort, ...(adaptive ? { mode: 'adaptive' } : {}) } }, fixtures: [nativeFixture(cell, true)] },
      check(output, language) {
        assert.equal(output.ok, false, 'a host without a streaming binding refuses a stream');
        assert.equal(output.requests.length, 0);
        assert.equal(output.decisions.length, 0);
        // Its singleton Group binds no streaming: TypeScript and Rust refuse the Group's behavior,
        // Python the member's streaming lifecycle.
        if (language === 'python') {
          assert.equal(output.error.kind, 'FidelityError');
          assert.equal(output.error.phase, 'request');
          assert.deepEqual(output.error.issues.map(({ path, feature, fidelity }) => ({ path, feature, fidelity })), [{ path: '$.stream', feature: 'streaming.lifecycle', fidelity: 'unsupported' }]);
        } else {
          const group = scope.authority.deploymentGroups.find((candidate) => candidate.publicModelId === cell.alias);
          assert.equal(output.error.kind, 'UnsupportedRequest');
          assert.equal(output.error.message, `compiled public group: Group ${group.groupId} does not admit requested behavior streaming.lifecycle`);
        }
      },
    });
    for (const operation of streams ? ['responses.create', 'responses.stream'] : ['responses.create']) for (const requested of approximation === undefined ? [policy] : ['strict', policy]) {
      const streamed = operation.endsWith('.stream');
      cases.push({
        name: `messages-reasoning/${cell.deploymentId}/${operation}${approximation === undefined ? '' : `/${requested}`}`, contract: 'reasoning.installed-messages-wire', dialect: cell.dialect,
        inputAuthority: scope.inputAuthority,
        command: { authority: scope.authority, credentials, operation, fidelity: requested, observeFidelity: true, input: { model: cell.alias, input: 'Reply ready.', store: false, maxOutputTokens: maximum, reasoning: { effort, ...(adaptive ? { mode: 'adaptive' } : {}) } }, fixtures: [nativeFixture(cell, streamed)] },
        check(output, language) {
          if (approximation !== undefined && requested === 'strict') {
            assert.equal(output.ok, false, 'a reviewed approximation requires explicit best effort');
            assert.equal(output.requests.length, 0);
            assert.equal(output.error.kind, 'FidelityError');
            assert.equal(output.error.phase, 'request');
            const finding = output.error.issues.find((issue) => issue.path === approximation.when.canonicalPath && issue.fidelity === 'unsupported');
            assert.ok(finding, 'strict refusal identifies the approximated reasoning control');
            assert.match(finding.reason ?? finding.feature, /approximat/u, 'strict refusal explains the reviewed approximation');
            assert.equal(output.decisions.length, 0);
            return;
          }
          assert.equal(output.ok, true, JSON.stringify(output.error));
          assert.equal(output.requests.length, 1, 'one admitted reasoning operation dispatches once');
          const sent = output.requests[0].body;
          // A host that takes the model in the path (Bedrock's InvokeModel) names it there, not in the body.
          if (cell.nativeTransport?.messagesEnvelope?.model === 'path') {
            assert.equal(sent.model, undefined);
            assert.ok(decodeURIComponent(new URL(output.requests[0].url).pathname).includes(`/model/${cell.upstreamModelId}/`));
          } else assert.equal(sent.model, cell.upstreamModelId);
          assert.equal(sent.max_tokens, maximum);
          assert.deepEqual(sent.thinking, adaptive ? { type: 'adaptive' } : effortOnly ? undefined : { type: 'enabled', budget_tokens: budget });
          assert.equal(sent.output_config?.effort, adaptive || effortOnly ? effort : undefined);
          assert.equal(output.decisions.length, 1, 'the admitted reasoning decision is observable');
          assert.equal(output.decisions[0].policy, requested);
          if (approximation !== undefined) assert.ok(output.decisions[0].degradations.some((loss) => loss.path === approximation.when.canonicalPath && loss.code === approximation.resultContract.reportCode), 'the reviewed manual-budget approximation is disclosed');
          if (streamed) {
            const terminal = output.result.filter((event) => ['response.completed', 'response.failed', 'response.incomplete'].includes(event.type));
            assert.equal(terminal.length, 1);
            assert.equal(terminal[0].type, 'response.completed');
            assert.equal(responseText(terminal[0].response), 'ready λ');
            assert.equal(terminal[0].response.usage.totalTokens, 5);
          } else {
            assert.equal(output.result.status, 'completed');
            assert.equal(responseText(output.result), 'ready λ');
            assert.equal(output.result.usage.totalTokens, 5);
          }
        },
      });
    }
  }
  for (const [field, parameterId, candidates] of reasoningControls) {
    const bound = cells.map((cell) => {
      const group = authority.deploymentGroups.find((group) => group.publicModelId === cell.alias);
      const bindings = singleWireOperation(group).effectiveBehaviorBindings.filter((binding) => binding.parameterBindings.some((ref) => ref.parameterId === parameterId));
      return { cell, group, bindings, refs: bindings.flatMap((binding) => binding.parameterBindings.filter((ref) => ref.parameterId === parameterId)) };
    }).filter((selection) => selection.refs.length > 0);
    assert.ok(bound.length > 0, `installed reasoning control ${parameterId} requires a public proof`);
    const selected = bound.find(({ group }) => !singleWireOperation(group).fidelityAdmission.degradationDecisions.some((rule) => rule.action === 'approximate' && rule.when.canonicalPath === `$.reasoning.${field}`)) ?? bound[0];
    const domain = domains.get(selected.refs[0].parameterDomainId);
    const value = domain.kind === 'enum' ? domain.values[0] : domain.minimum;
    const rejected = candidates.find((candidate) => !selected.refs.every((ref) => inDomain(candidate, domains.get(ref.parameterDomainId))));
    const variants = [['bound', value, true], ...(rejected === undefined ? [] : [['outside-domain', rejected, false]])];
    for (const [variant, value, admitted] of variants) cases.push({
      name: `reasoning-parameters/${field}/${variant}`, contract: 'reasoning.reviewed-parameter-domain', dialect: selected.cell.dialect,
      command: { authority, credentials, operation: 'responses.create', fidelity: 'strict', input: { model: field === 'includeThoughts' ? selected.cell.alias : selected.cell.referenceAlias ?? selected.cell.alias, input: 'Reply ready.', store: false, maxOutputTokens: Math.min(8192, selected.cell.limits.maxOutputTokens ?? 8192), reasoning: { [field]: value } }, fixtures: [nativeFixture(selected.cell, false)] },
      check(output, language) {
        assert.equal(output.ok, admitted, JSON.stringify(output.error)); assert.equal(output.requests.length, admitted ? 1 : 0, 'closed reasoning domains decide before dispatch');
        if (admitted && field === 'includeThoughts') assert.equal(output.requests[0].body.generationConfig.thinkingConfig.includeThoughts, value);
      },
    });
    const unbound = cells.map((cell) => ({ cell, group: authority.deploymentGroups.find((group) => group.publicModelId === cell.alias) }))
      .find(({ cell, group }) => cell.dialect === 'openai.responses' && !singleWireOperation(group).effectiveBehaviorBindings.some((binding) => binding.parameterBindings.some((ref) => ref.parameterId === parameterId)));
    if (unbound === undefined) continue;
    for (const fidelity of ['strict', 'best_effort']) {
      const drop = singleWireOperation(unbound.group).fidelityAdmission.degradationDecisions.find((rule) => rule.when.canonicalPath === `$.reasoning.${field}` && rule.action !== 'approximate');
      const admitted = fidelity === 'best_effort' && drop !== undefined;
      cases.push({
        name: `reasoning-parameters/${field}/unbound/${fidelity}`, contract: 'reasoning.reviewed-parameter-domain', dialect: unbound.cell.dialect,
        command: { authority, credentials, operation: 'responses.create', fidelity, input: { model: unbound.cell.alias, input: 'Reply ready.', store: false, reasoning: { [field]: candidates[0] } }, fixtures: [nativeFixture(unbound.cell, false)] },
        check(output) {
          assert.equal(output.ok, admitted, JSON.stringify(output.error));
          assert.equal(output.requests.length, admitted ? 1 : 0);
          if (admitted) assert.ok(output.result.fidelity.degradations.some((loss) => loss.path === `$.reasoning.${field}` && loss.code === drop.resultContract.reportCode), 'an approved omitted control is disclosed');
        },
      });
    }
    const dropped = cells.filter((cell) => cell.dialect === 'openai.chat-completions' || cell.dialect === 'openai.responses')
      .map((cell) => ({ cell, group: authority.deploymentGroups.find((group) => group.publicModelId === cell.alias) }))
      .find(({ group }) => !singleWireOperation(group).effectiveBehaviorBindings.some((binding) => binding.parameterBindings.some((ref) => ref.parameterId === parameterId))
        && singleWireOperation(group).fidelityAdmission.degradationDecisions.some((rule) => rule.when.canonicalPath === `$.reasoning.${field}` && rule.action !== 'approximate'));
    if (dropped !== undefined) {
      const rule = singleWireOperation(dropped.group).fidelityAdmission.degradationDecisions.find((rule) => rule.when.canonicalPath === `$.reasoning.${field}` && rule.action !== 'approximate');
      cases.push({
        name: `reasoning-parameters/${field}/approved-drop`, contract: 'reasoning.reviewed-parameter-domain', dialect: dropped.cell.dialect,
        command: { authority, credentials, operation: 'responses.create', fidelity: 'best_effort', input: { model: dropped.cell.alias, input: 'Reply ready.', store: false, reasoning: { [field]: candidates[0] } }, fixtures: [nativeFixture(dropped.cell, false)] },
        check(output) {
          assert.equal(output.ok, true, JSON.stringify(output.error)); assert.equal(output.requests.length, 1);
          assert.ok(output.result.fidelity.degradations.some((loss) => loss.path === `$.reasoning.${field}` && loss.code === rule.resultContract.reportCode), 'reviewed parameter omission is disclosed');
        },
      });
    }
  }

  cases.push(...assistantReplayScenarios({ authority, cells, credentials }));
  cases.push(...standaloneReviewedHostScenarios(credentials, authority));
  cases.push(...manualThinkingScenarios({ authority, cells, credentials }));

  for (const dialect of new Set(cells.map((candidate) => candidate.dialect))) {
    const selected = cells.find((candidate) => candidate.dialect === dialect);
    for (const operation of ['responses.create', 'responses.stream']) {
      const streamed = operation.endsWith('.stream');
      cases.push({
        name: `core-invocation/${dialect}/${operation}`,
        contract: 'core.public-provider-canonical-invocation', dialect,
        command: { credentials, operation, fidelity: 'strict', coreProvider: { providerId: selected.providerId, dialect, model: selected.upstreamModelId, origin: selected.providerApiOrigin, credential: selected.credential },
          input: { model: 'fixture-caller-model', input: 'Reply ready.' }, fixtures: [nativeFixture(selected, streamed)],
        },
        check(output) {
          assert.equal(output.ok, true, JSON.stringify(output.error));
          assert.equal(output.requests.length, 1);
          if (dialect === 'google.generate-content') assert.ok(decodeURIComponent(output.requests[0].url).includes(`/models/${selected.upstreamModelId}:`));
          else assert.equal(output.requests[0].body.model, selected.upstreamModelId);
          if (streamed) {
            assert.ok(output.result.length > 0);
            assert.ok(output.result.every((event) => event.inputIndex === 0 && event.responseIndex === 0 && event.candidateIndex === 0));
            const terminal = output.result.filter((event) => ['response.completed', 'response.incomplete', 'response.failed'].includes(event.event.type));
            assert.equal(terminal.length, 1);
            assert.equal(terminal[0].event.type, 'response.completed');
            assert.equal(streamText(output.result.map((event) => event.event)), 'ready λ');
          } else {
            assert.deepEqual(output.result.coordinates, [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }]);
            assert.equal(output.result.responses.length, 1);
            assert.equal(responseText(output.result.responses[0]), 'ready λ');
            assert.equal(output.result.responses[0].model, selected.upstreamModelId);
            assert.equal(output.result.fidelity.policy, 'strict');
          }
        },
      });
    }
  }
  return cases;
}

function selectedScenarios(configuration) {
  const all = (configuration.scenarioPrefix?.startsWith('standalone-reviewed-host/')
    ? standaloneReviewedHostScenarios(configuration.credentials, configuration.authority)
    : configuration.scenarioPrefix?.startsWith('manual-thinking/') ? manualThinkingScenarios(configuration) : scenarios(configuration))
    .filter(({ name }) => configuration.scenarioPrefix === undefined || name.startsWith(configuration.scenarioPrefix));
  if (configuration.partition === undefined) return all;
  const { index, count } = configuration.partition;
  assert.ok(Number.isSafeInteger(count) && count > 0 && Number.isSafeInteger(index) && index >= 0 && index < count);
  return all.filter((_, position) => position % count === index);
}

const caseIds = (languages, cases) => cases.flatMap(({ name }) => languages.map((language) => `${language}/contracts/${name}`));

export function contractCaseIds(configuration) {
  return caseIds(configuration.languages, selectedScenarios(configuration));
}

/**
 * Prepare the catalogue-derived cases once when replaying multiple observations of the same authority.
 * The runner's `caseIds` are the prepared cases' ids, as `contractCaseIds` lists them.
 */
export function prepareContractRunner(configuration) {
  const cases = selectedScenarios(configuration);
  const measure = ({ scenarioPrefix, consume }) => measureContracts(configuration.languages,
    scenarioPrefix === undefined ? cases : cases.filter(({ name }) => name.startsWith(scenarioPrefix)), consume);
  measure.caseIds = caseIds(configuration.languages, cases);
  return measure;
}

export async function runContracts(configuration) {
  return prepareContractRunner(configuration)({ consume: configuration.consume });
}

/** Each rule checks the intended contract independently of reference equality. */
async function measureContracts(languages, selected, consume) {
  const expectedCaseIds = caseIds(languages, selected);
  const results = [];
  const references = new Map();
  for (const { name, command, warmup, contract, check, inputAuthority, dialect = 'openai.chat-completions', compare = 'all' } of selected) {
    for (const language of languages) {
      const id = `${language}/contracts/${name}`;
      let started = performance.now();
      let output;
      try {
        if (warmup !== undefined) {
          // These cases measure a deadline shared across two model steps, not
          // process-wide schema initialization. Each command resets captures.
          const prepared = await consume(language, warmup);
          assert.equal(prepared.ok, true, `helper warmup failed: ${JSON.stringify(prepared.error)}`);
          assert.equal(prepared.requests.length, 2, 'warmup exercises both model steps');
          assert.equal(prepared.toolExecutions, 1, 'warmup exercises the tool schema');
          finalResponse(prepared, warmup.operation);
          started = performance.now();
        }
        output = await consume(language, command);
        check(output, language);
        assertRunIdentity(output, command);
        if (language === 'typescript') {
          references.set(name, output);
        }
        else if (output.ok && references.get(name)?.ok) {
          const reference = references.get(name);
          assert.equal(output.requests.length, reference.requests.length);
          for (let index = 0; index < output.requests.length; index++) {
            assert.equal(output.requests[index].method, reference.requests[index].method);
            assert.equal(output.requests[index].url, reference.requests[index].url);
            assert.deepEqual(output.requests[index].body, reference.requests[index].body, 'the complete upstream request preserves controls');
          }
          const clocks = generatedClockFields(dialect, command.fixtures);
          // A custom model's provider label is a recorded language difference (spec/sdk-facade.md §6).
          if (compare === 'all') {
            const normalize = command.operation === 'native.responses.parse' ? (value) => normalizeNative(value, dialect, command.fixtures) : (value) => normalizeGenerated(value, clocks);
            assert.deepEqual(normalize(output.result), normalize(reference.result), 'the complete public result preserves fields and replay state');
          }
          if (compare === 'terminal') assert.deepEqual(normalizeGenerated(terminalResponse(output.result), clocks), normalizeGenerated(terminalResponse(reference.result), clocks), 'the terminal response preserves output, status and usage');
        }
        results.push({ id, contract, passed: true, ...output, ...(inputAuthority === undefined ? {} : { inputAuthority }), durationMs: performance.now() - started });
      } catch (error) { results.push({ id, contract, passed: false, observed: output, ...(inputAuthority === undefined ? {} : { inputAuthority }), error: error.message, durationMs: performance.now() - started }); }
      if (results.length % 30 === 0) process.stderr.write(`contracts ${results.length}/${expectedCaseIds.length}: ${id}\n`);
    }
  }
  return { results, expectedCaseIds, unsupportedScenarios: [], referenceDiscrepancies: [] };
}
