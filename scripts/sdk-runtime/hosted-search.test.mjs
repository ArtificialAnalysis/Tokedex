// Enumerate the catalogue independently of each engine's eligibility filter.
// An ordinary answer exercises acceptance only. Separate evidence tests below
// require completed actions and citations, including on a streamed response.
import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import { reviewedAnthropicMessagesWire } from '@tokedex/codecs/anthropic';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, test } from 'vitest';
import { validateCatalogueFile } from '@tokedex/provider-configuration/catalogue-file';
import { deepFreeze } from '@tokedex/provider-runtime-assets/trusted-composition';
import { openAiCompatibleHost } from '@tokedex/openai-compatible';
import { cataloguePath, fixtureCredentials, retainAuthorityClosure } from './authority.mjs';
import { nativeFixture } from './fixtures.mjs';
import { consumeGateway } from './gateway-consumer.mjs';
import { SURFACES } from './live-cell.mjs';
import { dispatchesOf } from './live-support.mjs';
import { closeConsumers, consume } from './parity.mjs';

const { compiled } = validateCatalogueFile(JSON.parse(await readFile(cataloguePath, 'utf8')));
const deployments = new Map(compiled.deployments.filter(d => d.enabled).map(d => [d.deploymentId, d]));
const translated = 'provider.degradation.hosted_web_search_translated';
const gemini = 'google.generate-content';
const chat = 'openai.chat-completions';
const messages = 'anthropic.messages';
const responses = 'openai.responses';
const tools = [{ type: 'web_search' }];
const prompt = 'Search for RFC 9110.';
const history = [{ role: 'user', content: prompt }];
const declarations = {
  [responses]: ['responses', { input: prompt, tools }],
  [messages]: ['messages', { messages: history, max_tokens: 1024, tools: [{ type: 'web_search_20250305', name: 'web_search' }] }],
  [chat]: ['chat.completions', { messages: history, web_search_options: {} }],
  [gemini]: ['generate_content', { contents: [{ role: 'user', parts: [{ text: prompt }] }], tools: [{ googleSearch: {} }] }],
};

const targets = [];
for (const group of compiled.deploymentGroups) {
  if (!group.enabled || group.addressable === false) continue;
  const client = group.clientDialectId;
  for (const id of group.deploymentIds) {
    const deployment = deployments.get(id);
    if (!deployment) continue;
    const op = deployment.operations.find(o => o.operationId === memberSlice(group, deployment).operationId);
    const dialect = op.providerDialectId;
    const grant = op.fidelityAdmission.degradationDecisions.find(d => d.clientDialectId === client
      && /^translate-hosted-web-search(?:-explicit)?$/u.test(d.degradationId));
    const native = client === dialect && op.effectiveBehaviorBindings.some(b => /\.(?:google-search|web-search)\.v\d+$/u.test(b.behaviorContractId));
    if (!grant && !native) continue;
    const cell = { ...deployment, dialect, tokenEndpoint: op.authProfile?.tokenEndpoint, upstreamModelId: deployment.wireModelId ?? deployment.upstreamModelId };
    const host = dialect === chat ? openAiCompatibleHost(cell.providerId)?.webSearchTool : undefined;
    if (dialect === chat) assert.ok(host, id);
    const expected = dialect === chat ? [{ type: host === 'orchestrated' ? 'web_search' : host }] : declarations[dialect][1].tools;
    targets.push({ group, client, grant, cell, host, expected });
  }
}
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const account = JSON.stringify({ type: 'service_account', private_key_id: 'fixture-id', client_email: 'search@fixture.example',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });

// The Group's validated catalogue is identical across surfaces and turns. Each
// invocation still supplies its own credentials, replay and request settings.
const authorities = new Map();
function authorityFor(group) {
  if (!authorities.has(group)) authorities.set(group, deepFreeze(retainAuthorityClosure(compiled, [group.groupId])));
  return authorities.get(group);
}

async function invoke(surface, target, fixture, stream = false, fidelity = 'best_effort', overrides = {}) {
  const { group, client, cell } = target;
  const [resource, body] = declarations[client];
  const authority = authorityFor(group);
  const credentials = fixtureCredentials({ deployments: [cell] }, cell.tokenEndpoint ? account : 'fixture-key');
  const fixtures = fixture ? [fixture] : [];
  if (cell.tokenEndpoint && fixture) fixtures.unshift({ json: { access_token: 'fixture', expires_in: 3600, token_type: 'Bearer' } });
  const command = { authority, credentials, providers: [cell.providerId], fixtures, input: { model: group.publicModelId, ...body, ...overrides },
    operation: 'native.' + resource + (stream ? '.stream' : '.create') };
  if (command.input.tools === undefined) delete command.input.tools;
  return surface === 'gateway' ? consumeGateway({ ...command, nativeHeaders: fidelity === null ? {} : { 'x-tokedex-fidelity-policy': fidelity } })
    : consume(surface, { ...command, ...(fidelity === null ? {} : { fidelity }), observeFidelity: true });
}
afterAll(closeConsumers);

for (const surface of SURFACES) {
  for (const client of Object.keys(declarations)) {
    test(`${surface} preserves every pinned live search declaration from ${client}`, async () => {
      const rows = targets.filter(t => t.client === client);
      assert.ok(rows.length, client);
      const failures = [];
      for (const target of rows) {
        const { cell, grant, expected } = target;
        try {
          const output = await invoke(surface, target, nativeFixture(cell, false));
          assert.equal(output.ok, true, JSON.stringify(output.error));
          const requests = dispatchesOf(cell, output.requests);
          assert.equal(requests.length, 1);
          assert.deepEqual(requests[0].body.tools, expected);
          if (grant) {
            const decision = surface === 'gateway' ? output.fidelityReport : output.decisions.at(-1);
            assert.ok(decision?.degradations.some(d => d.code === translated && d.path === '$.tools'), JSON.stringify(decision));
          }
        } catch (error) {
          failures.push(cell.deploymentId + ' ' + error.message);
        }
      }
      assert.deepEqual(failures, []);
    });
  }
}

const uri = 'https://example.org/rfc';
const title = 'HTTP Semantics';
const answer = title + ' ' + uri;
const query = 'RFC 9110';
const citation = { title, url: uri };
const annotation = { type: 'url_citation', url_citation: { ...citation, start_index: 0, end_index: title.length } };

function evidenceFixture({ cell, host }, stream, { roundProof, queries } = {}) {
  const { json } = nativeFixture(cell, false, answer);
  if (cell.dialect === messages) {
    const call = { type: 'server_tool_use', name: 'web_search', input: queries ? { queries } : { query }, id: 'srv_search' };
    const found = { type: 'web_search_tool_result', tool_use_id: call.id,
      content: [{ type: 'web_search_result', ...citation, encrypted_content: 'fixture', page_age: null }] };
    const location = { type: 'web_search_result_location', ...citation, encrypted_index: 'fixture', cited_text: title };
    if (!stream) return { json: { ...json, content: [call, found, { type: 'text', text: answer, ...(queries ? {} : { citations: [location] }) }, { type: 'text', text: '.' }] } };
    const events = [
      { type: 'message_start', message: { ...json, content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { ...call, input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: found },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
      ...(queries ? [] : [{ type: 'content_block_delta', index: 2, delta: { type: 'citations_delta', citation: location } }]),
      { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: answer } },
      { type: 'content_block_stop', index: 2 },
      { type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: '.' } },
      { type: 'content_block_stop', index: 3 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ];
    if (queries) {
      delete events[0].message.stop_reason;
      delete events[0].message.stop_sequence;
      events.at(-2).usage.output_tokens_details = {};
      events.at(-2).usage.server_tool_use = { web_search_requests: 1 };
    }
    return { text: events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join('') };
  }
  const action = { type: 'search', queries: [query] };
  const evidence = { annotations: [annotation] };
  if (host === 'deepseek_web_search') {
    evidence.server_tool_calls = [{ calls: [{ type: host, id: 'search', status: 'completed', action, sources: [citation] }] }];
  } else if (host === 'orchestrated') {
    evidence.annotations.push({ type: 'tool_use', tool_use: { name: 'web_search', call_id: 'search', arguments: JSON.stringify({ query }), status: 'completed' } });
  } else {
    evidence.annotations = [{ type: 'url_citation', ...citation }];
    json.usage.web_search_usage = { tool_usage: 2, page_usage: 7 };
  }
  if (!stream) {
    Object.assign(json.choices[0].message, evidence);
    return { json };
  }
  const chunk = { id: json.id, created: json.created, object: 'chat.completion.chunk', model: json.model };
  const frame = (delta, finish = null) => ({ ...chunk, choices: [{ index: 0, delta, finish_reason: finish }] });
  const packets = host === 'orchestrated' ? [
    frame({ role: 'assistant', tool_calls: [{ index: 0, id: 'search', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query }) } }] }),
    frame({}, 'tool_calls'),
    { ...chunk, choices: [], usage: { prompt_tokens: 10, completion_tokens: 11, total_tokens: 21, completion_tokens_details: { reasoning_tokens: 7 } } },
  ] : [];
  packets.push(frame({ role: 'assistant', content: answer }), frame(roundProof ? { annotations: roundProof } : evidence, 'stop'), { ...chunk, choices: [], usage: json.usage });
  return { text: packets.map(p => 'data: ' + JSON.stringify(p) + '\n\n').join('') + 'data: [DONE]\n\n' };
}

for (const surface of SURFACES) {
  for (const protocol of ['deepseek_web_search', 'orchestrated', 'web_search', messages]) {
    test(`${surface} returns buffered and streamed search evidence for ${protocol}`, async () => {
      const target = targets.find(t => t.client === responses && (t.host ?? t.cell.dialect) === protocol);
      assert.ok(target, protocol);
      const refused = await invoke(surface, target, undefined, false, 'strict');
      assert.equal(refused.ok, false);
      assert.equal(refused.requests.length, 0);
      for (const stream of [false, true]) {
        const run = await invoke(surface, target, evidenceFixture(target, stream), stream);
        assert.equal(run.ok, true, JSON.stringify(run.error));
        assert.equal(run.requests.length, 1);
        const result = stream ? run.result.find(e => e.type === 'response.completed')?.response : run.result;
        assert.ok(result, JSON.stringify(run.result).slice(-650));
        const searches = result.output.filter(i => i.type === 'web_search_call');
        assert.equal(searches.length, 1, JSON.stringify(result.output));
        assert.equal(searches[0].status, 'completed');
        assert.equal(result.output.some(i => i.type === 'function_call'), false);
        const part = result.output.find(i => i.type === 'message').content[0];
        assert.equal(part.text, answer);
        assert.equal(part.annotations[0].url, uri);
        if (protocol === messages) {
          assert.equal(part.annotations[0].end_index, answer.length);
          const replies = result.output.filter(i => i.type === 'message');
          assert.deepEqual(replies.map(i => i.content.map(p => p.text)), [[answer, '.']]);
        }
        if (stream) {
          if (protocol === 'orchestrated') {
            assert.deepEqual(result.output.map(i => i.type), ['web_search_call', 'message']);
            assert.deepEqual([result.usage.input_tokens, result.usage.output_tokens, result.usage.total_tokens], [13, 13, 26]);
            assert.equal(result.usage.output_tokens_details.reasoning_tokens, 7);
            for (const proof of [[annotation], []]) {
              const replay = await invoke(surface, target, evidenceFixture(target, true, { roundProof: proof }), true);
              assert.equal(replay.ok, true, JSON.stringify(replay.error));
              const terminal = replay.result.find(e => e.type === 'response.completed').response;
              assert.deepEqual(terminal.output.map(i => i.status), [proof.length ? 'completed' : 'failed', 'completed']);
            }
          }
          const events = run.result.map(e => e.type);
          assert.ok(events.includes('response.output_text.annotation.added'));
          assert.ok(events.indexOf('response.output_text.annotation.added') < events.indexOf('response.completed'));
        }
      }
    });
  }
}

for (const surface of SURFACES) {
  test(`${surface} applies best effort by default to Messages search with a client identifier and preserves plural queries`, async () => {
    const usesClient = t => t.cell.native?.messagesWire?.webSearchClient === 'cli';
    const target = targets.find(t => t.client === responses && usesClient(t));
    assert.ok(target);
    const client = 'x-anthropic-billing-header: cc_entrypoint=cli;';
    const instructions = 'Give a brief answer.';
    const lookup = { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } };
    const plain = await invoke(surface, target, nativeFixture(target.cell, false), false, 'best_effort', { instructions, tools: [lookup] });
    assert.ok(plain.ok, JSON.stringify(plain.error));
    assert.deepEqual(plain.requests[0].body.system.map(s => s.text), [instructions]);
    for (const cached of [false, true]) {
      const overrides = { instructions, tools: [{ type: 'web_search', external_web_access: !cached }, lookup], tool_choice: 'auto', reasoning: { effort: 'none' } };
      const denied = await invoke(surface, target, undefined, false, 'strict', overrides);
      assert.ok(!denied.ok && !denied.requests.length && !denied.harnessError, JSON.stringify(denied.error));
      for (const stream of [false, true]) {
        // null omits the gateway header or SDK option.
        for (const fidelity of ['best_effort', null]) {
          const queries = [query, 'HTTP semantics'];
          const fixture = evidenceFixture(target, stream, { queries });
          const run = await invoke(surface, target, fixture, stream, fidelity, overrides);
          assert.ok(run.ok, JSON.stringify(run.error));
          const upstream = run.requests[0].body;
          assert.deepEqual(upstream.system.map(s => s.text), [client, instructions]);
          assert.deepEqual(upstream.thinking, { type: 'disabled' });
          assert.deepEqual(upstream.tools.map(t => t.name), ['web_search', 'lookup']);
          const report = surface === 'gateway' ? run.fidelityReport : run.decisions.at(-1);
          const code = cached ? 'provider.degradation.responses.cached_search_as_live_search' : translated;
          assert.ok(report.degradations.some(d => d.code === code));
          const result = stream ? run.result.find(e => e.type === 'response.completed')?.response : run.result;
          const [search, message] = result.output;
          assert.equal(search.status, 'completed');
          assert.deepEqual(search.action, { type: 'search', queries, sources: [{ type: 'url', url: uri }] });
          assert.deepEqual(message.content[0].annotations, []);
        }
      }
    }
    // The ordinary Codex declaration combines cached search with local namespaces.
    const codex = await invoke(surface, target, evidenceFixture(target, true, { queries: [query] }), true, 'best_effort', {
      store: false, parallel_tool_calls: true, include: ['reasoning.encrypted_content'], tool_choice: 'auto',
      reasoning: { effort: 'none' },
      tools: [{ type: 'web_search', external_web_access: false }, lookup, { type: 'namespace', name: 'local', description: 'Local tools', tools: [lookup] }],
    });
    assert.ok(codex.ok, JSON.stringify(codex.error));
    assert.deepEqual(codex.requests[0].body.tools.map(t => t.name), ['web_search', 'lookup', 'local__lookup']);
    assert.ok(codex.result.some(e => e.type === 'response.completed' && e.response.output[0]?.status === 'completed'));
    const route = targets.find(t => t.client === messages && usesClient(t));
    for (const controls of [
      { tools: [{ ...declarations[messages][1].tools[0], allowed_domains: ['example.org'] }] },
      { tool_choice: { type: 'tool', name: 'web_search' } },
      { tool_choice: { type: 'none' } },
    ]) {
      const run = await invoke(surface, route, undefined, false, 'best_effort', controls);
      assert.ok(!run.ok && !run.requests.length && !run.harnessError, JSON.stringify(run.error));
    }
  });

  test(`${surface} hands off local calls when a mixed search round ends in a separate frame`, async () => {
    const target = targets.find(t => t.host === 'orchestrated' && t.client === responses);
    const { json } = nativeFixture(target.cell, false);
    const chunk = { id: json.id, created: json.created, object: 'chat.completion.chunk', model: json.model };
    const frame = (delta, finish = null) => ({ ...chunk, choices: [{ index: 0, delta, finish_reason: finish }] });
    const lookup = { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } };
    const hosted = { id: 'search', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query }) } };
    const local = { id: 'local', type: 'function', function: { name: 'lookup', arguments: '{' } };
    for (const calls of [[hosted, local], [local, hosted]]) {
      const packets = [
        frame({ role: 'assistant', tool_calls: [{ ...calls[0], index: 0 }] }),
        frame({ tool_calls: [{ ...calls[1], index: 1 }] }),
        frame({ tool_calls: [{ index: calls.indexOf(local), function: { arguments: '}' } }] }),
        frame({}, 'tool_calls'),
        { ...chunk, choices: [], usage: json.usage },
      ];
      const fixture = { text: packets.map(p => 'data: ' + JSON.stringify(p) + '\n\n').join('') + 'data: [DONE]\n\n' };
      const run = await invoke(surface, target, fixture, true, 'best_effort', { tools: [...tools, lookup] });
      assert.ok(run.ok, JSON.stringify(run.error));
      const response = run.result.find(e => e.type === 'response.completed')?.response;
      assert.ok(response, JSON.stringify(run.result).slice(-650));
      assert.deepEqual(response.output.map(i => [i.type, i.call_id, i.name, i.arguments]), [['function_call', 'local', 'lookup', '{}']]);
    }
  });

  test(`${surface} preserves parallel tool controls for a sole Messages search declaration`, async () => {
    const target = targets.find(t => t.client === messages && t.cell.dialect === messages && !t.cell.native?.messagesWire?.webSearchClient);
    const choice = { type: 'auto', disable_parallel_tool_use: true };
    const run = await invoke(surface, target, nativeFixture(target.cell, false), false, 'best_effort', { tool_choice: choice });
    assert.ok(run.ok, JSON.stringify(run.error));
    assert.deepEqual(run.requests[0].body.tools, target.expected);
    assert.deepEqual(run.requests[0].body.tool_choice, choice);
  });

  test(`${surface} refuses unsupported search constraints without sending or stripping them`, async () => {
    const target = targets.find(t => t.host === 'deepseek_web_search' && t.client === responses);
    const declaration = tools[0];
    const live = { ...declaration, external_web_access: true };
    const accepted = await invoke(surface, target, nativeFixture(target.cell, false), false, 'best_effort', { tools: [live] });
    assert.equal(accepted.ok, true, JSON.stringify(accepted.error));
    assert.deepEqual(dispatchesOf(target.cell, accepted.requests).map(r => r.body.tools), [target.expected]);
    for (const controls of [
      { tool_choice: 'none' },
      { tools: [declaration, declaration] },
      { tools: [{ ...live, filters: { allowed_domains: ['example.org'] } }] },
      { tools: [{ ...declaration, search_context_size: 'high' }] },
      { tools: [{ ...declaration, filters: { allowed_domains: ['example.org'] } }] },
      { tools: [declaration, { type: 'function', name: 'web_search', parameters: { type: 'object' } }] },
    ]) {
      const output = await invoke(surface, target, undefined, false, 'best_effort', controls);
      assert.equal(output.ok, false);
      assert.equal(output.requests.length, 0, JSON.stringify(controls));
      assert.ok(!output.harnessError, JSON.stringify(output.error));
    }
    const messageTarget = targets.find(t => t.host === 'deepseek_web_search' && t.client === messages);
    const filtered = await invoke(surface, messageTarget, undefined, false, 'best_effort', {
      tools: [{ ...declarations[messages][1].tools[0], allowed_domains: ['example.org'] }],
    });
    assert.equal(filtered.ok, false);
    assert.equal(filtered.requests.length, 0);
    const limited = await invoke(surface, messageTarget, undefined, false, 'best_effort', {
      tools: [{ ...declarations[messages][1].tools[0], max_uses: 8 }],
      tool_choice: { type: 'auto' },
    });
    assert.equal(limited.ok, false);
    assert.equal(limited.requests.length, 0);
    assert.ok(!limited.harnessError, JSON.stringify(limited.error));
    if (surface === 'gateway' || surface === 'typescript') {
      if (surface === 'gateway') assert.equal(limited.status, 422);
      assert.match(limited.error.message, /max_uses.*Messages/u);
      assert.doesNotMatch(filtered.error.message, /max_uses/u);
    }
  });

  test(`${surface} keeps local functions and projects completed search history without replaying provider state`, async () => {
    const target = targets.find(t => t.host === 'deepseek_web_search' && t.client === responses);
    const lookup = { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } };
    const overrides = {
      tools: [...tools, lookup],
      input: [
        { role: 'user', content: prompt },
        { type: 'web_search_call', id: 'ws_old', status: 'completed', action: { type: 'search', query, sources: [{ type: 'url', url: uri }] } },
        { role: 'user', content: 'Summarise the result.' },
      ],
    };
    const output = await invoke(surface, target, nativeFixture(target.cell, false), false, 'best_effort', overrides);
    assert.equal(output.ok, true, JSON.stringify(output.error));
    assert.equal(output.requests.length, 1);
    const upstream = output.requests[0].body;
    assert.equal(upstream.tools[0].type, 'deepseek_web_search');
    assert.equal(upstream.tools[1].function.name, 'lookup');
    const assistant = JSON.stringify(upstream.messages.find(m => m.role === 'assistant'));
    assert.ok(assistant.includes(query) && assistant.includes(uri) && !assistant.includes('ws_old'), assistant);
    const report = surface === 'gateway' ? output.fidelityReport : output.decisions.at(-1);
    assert.ok(report.degradations.some(d => d.path === '$.input' && d.target === 'assistant_text'));
  });

  test(`${surface} counts failed Messages searches towards a continuation limit`, async () => {
    const target = targets.find(t => t.client === messages && t.cell.dialect === messages && !t.cell.native?.messagesWire?.webSearchClient);
    const prior = [{ type: 'server_tool_use', id: 's', name: 'web_search', input: { query } },
      { type: 'web_search_tool_result', tool_use_id: 's', content: { type: 'web_search_tool_result_error', error_code: 'unavailable' } }];
    for (const limit of [1, 2]) {
      const overrides = {
        tools: [{ ...declarations[messages][1].tools[0], max_uses: limit, allowed_domains: ['example.org'] }],
        messages: [...history, { role: 'assistant', content: prior }],
      };
      const output = await invoke(surface, target, nativeFixture(target.cell, false), false, 'best_effort', overrides);
      assert.equal(output.ok, limit === 2, JSON.stringify(output.error));
      assert.equal(output.requests.length, limit - 1);
      if (limit === 2) {
        assert.equal(output.requests[0].body.tools[0].max_uses, 1);
        assert.deepEqual(output.requests[0].body.tools[0].allowed_domains, ['example.org']);
      }
    }
  });

  function signedTurn() {
    const target = targets.find(t => t.client === messages && t.cell.dialect === messages &&
      t.cell.providerId === 'anthropic' && t.grant && t.group.deploymentIds.length === 1);
    assert.ok(target, 'Expected an unambiguous Messages search translation');
    const thinking = { type: 'thinking', thinking: 'Check.', signature: 'signed' };
    const [call, found] = evidenceFixture(target, false).json.content;
    const text = { type: 'text', text: 'Check again.' };
    const next = { role: 'user', content: 'Repeat the search.' };
    async function replay(content, limit, follow = []) {
      return invoke(surface, target, nativeFixture(target.cell, false), false, 'best_effort', {
        tools: [{ ...declarations[messages][1].tools[0], max_uses: limit }],
        messages: [...history, { role: 'assistant', content }, ...follow],
      });
    }
    return { thinking, call, found, text, next, replay };
  }

  // The provider sees the searches in a restored signed prefix. Enforce
  // exhaustion without deducting the calls twice or rewriting the signed tool.
  test(`${surface} enforces signed search limits without rewriting the declaration`, async () => {
    const { thinking, call, found, text, next, replay } = signedTurn();
    const failed = { ...found, content: { type: 'web_search_tool_result_error', error_code: 'unavailable' } };
    for (const result of [found, failed]) {
      const prefix = [thinking, call, result, text];
      const exhausted = await replay(prefix, 1);
      assert.equal(exhausted.ok, false);
      assert.equal(exhausted.requests.length, 0);
      assert.match(exhausted.error.message, /max_uses|search limit exhausted/u);
      for (const [limit, follow] of [[2, []], [1, [next]]]) {
        const accepted = await replay(prefix, limit, follow);
        assert.equal(accepted.ok, true, JSON.stringify(accepted.error));
        assert.equal(accepted.requests.length, 1);
        const body = accepted.requests[0].body;
        assert.equal(body.tools[0].max_uses, limit);
        assert.deepEqual(body.messages[1].content, prefix);
      }
    }
  });

  test(`${surface} rejects signed search history that would reorder a call and result`, async () => {
    const { thinking, call, found, text, next, replay } = signedTurn();
    for (const state of [thinking, { type: 'redacted_thinking', data: 'redacted' }]) {
      const reordered = await replay([state, call, text, found], 2, [next]);
      assert.equal(reordered.ok, false);
      assert.equal(reordered.requests.length, 0);
      assert.match(reordered.error.message, /adjacent/u);
    }
  });
}

// Exercise real routing policy with a credentialled but incompatible middle hop.
for (const surface of SURFACES) {
  test(`${surface} skips incompatible search providers on retry and when credentials are missing`, async () => {
    const routes = targets.filter(t => t.client === responses && t.cell.dialect === messages);
    const first = routes.find(t => t.group.deploymentIds.length === 3
      && routes.filter(other => other.group === t.group).length === 2
      && targets.filter(other => other.group === t.group).length === 2);
    assert.ok(first);
    const { group } = first;
    const last = routes.find(t => t.group === group && t !== first);
    const middle = group.deploymentIds.map(id => deployments.get(id))
      .find(d => d && ![first.cell.providerId, last.cell.providerId].includes(d.providerId));
    assert.ok(middle);
    const authority = authorityFor(group);
    const failure = { status: 503, json: { type: 'error', error: { type: 'api_error', message: 'Unavailable' } } };
    for (const order of [[first, last], [last, first]]) {
      const [a, b] = order;
      for (const available of [[a, b], [a], [b]]) {
        const credentials = fixtureCredentials({ deployments: [...available.map(t => t.cell), middle] }, 'fixture-key');
        const command = {
          authority, credentials, input: { model: group.publicModelId, input: prompt, tools },
          operation: 'native.responses.create', providerOrder: [a.cell.providerId, middle.providerId, b.cell.providerId],
          fixtures: available.map(t => t === a ? failure : evidenceFixture(b, false)),
        };
        const run = surface === 'gateway'
          ? await consumeGateway({ ...command, nativeHeaders: { 'x-tokedex-fidelity-policy': 'best_effort' } })
          : await consume(surface, { ...command, fidelity: 'best_effort', observeFidelity: true });
        assert.equal(run.ok, available.includes(b), JSON.stringify(run.error));
        assert.deepEqual(run.requests.map(r => r.body.model), available.map(t => t.cell.upstreamModelId));
        for (const [i, request] of run.requests.entries()) {
          assert.deepEqual(request.body.tools, available[i].expected);
          assert.equal(new URL(request.url).hostname.includes('anthropic.com'), available[i].cell.providerId === 'anthropic');
        }
      }
    }
  });
}

function pendingFixture(target, truncate = false) {
  const { json } = nativeFixture(target.cell, false);
  const pending = { id: 'ws_pending', type: 'web_search_call', status: 'in_progress' };
  const completed = { ...pending, status: 'completed', action: { type: 'search', query, sources: [{ type: 'url', url: uri }] } };
  const events = [
    { type: 'response.created', response: { ...json, status: 'in_progress', output: [], usage: null } },
    { type: 'response.output_item.added', output_index: 0, item: pending },
    { type: 'response.web_search_call.searching', item_id: pending.id, output_index: 0 },
    { type: 'response.output_item.done', output_index: 0, item: completed },
    { type: 'response.completed', response: { ...json, output: [completed] } },
  ];
  const stream = frames => ({ text: frames.map((frame, sequence_number) =>
    `event: ${frame.type}\ndata: ${JSON.stringify({ ...frame, sequence_number })}\n\n`).join('') });
  return stream(truncate ? events.slice(0, 3) : events);
}

for (const surface of SURFACES) {
  test(`${surface} retains a pending native search until the action arrives`, async () => {
    const target = targets.find(t => t.client === responses && t.cell.dialect === responses && !t.grant);
    assert.ok(target);
    const run = await invoke(surface, target, pendingFixture(target), true, 'strict');
    assert.equal(run.ok, true, JSON.stringify(run.error));
    assert.deepEqual(run.result.find(e => e.type === 'response.output_item.added').item,
      { id: 'ws_pending', type: 'web_search_call', status: 'in_progress' });
    assert.equal(run.result.find(e => e.type === 'response.completed').response.output[0].action.query, query);
    const truncated = await invoke(surface, target, pendingFixture(target, true), true, 'strict');
    assert.ok(!truncated.ok || truncated.result.some(e => ['error', 'response.failed'].includes(e.type)));
  });

  for (const client of [messages, chat]) {
    test(`${surface} projects completed Responses search after pending events for ${client}`, async () => {
      const target = targets.find(t => t.client === client && t.cell.dialect === responses);
      const run = await invoke(surface, target, pendingFixture(target), true);
      assert.equal(run.ok, true, JSON.stringify(run.error));
      if (client === messages) {
        const blocks = run.result.filter(e => e.type === 'content_block_start').map(e => e.content_block);
        assert.deepEqual(blocks.map(b => b.type), ['server_tool_use', 'web_search_tool_result']);
        assert.equal(blocks[1].content[0].url, uri);
      } else {
        const annotations = run.result.flatMap(e => e.choices?.[0]?.delta?.annotations ?? []);
        assert.deepEqual(annotations.map(a => a.url_citation.url), [uri]);
      }
    });
  }

  test(`${surface} preserves a native Messages citation without server search history`, async () => {
    const target = targets.find(t => t.client === messages && t.cell.dialect === messages && !t.cell.native?.messagesWire?.webSearchClient);
    const location = { type: 'web_search_result_location', ...citation, encrypted_index: 'fixture', cited_text: title };
    const content = [{ type: 'text', text: answer, citations: [location] }];
    const run = await invoke(surface, target, nativeFixture(target.cell, false), false, 'best_effort', {
      tools: undefined, messages: [...history, { role: 'assistant', content }, { role: 'user', content: 'More' }],
    });
    assert.ok(run.ok, JSON.stringify(run.error));
    assert.deepEqual(run.requests[0].body.messages[1].content[0].citations, [location]);
  });

  test(`${surface} carries cited Chat history across dialects`, async () => {
    const target = targets.find(t => t.client === chat && t.cell.dialect !== chat);
    const prior = { role: 'assistant', content: answer, annotations: [annotation] };
    const run = await invoke(surface, target, nativeFixture(target.cell, false), false, 'best_effort', {
      messages: [...history, prior, { role: 'user', content: 'More' }],
    });
    assert.ok(run.ok, JSON.stringify(run.error));
    assert.ok(JSON.stringify(run.requests.at(-1).body).includes(answer));
  });

  test(`${surface} preserves named Messages search on a compatible route`, async () => {
    const target = targets.find(t => t.client === messages && t.cell.dialect === messages
      && !t.cell.native?.messagesWire?.webSearchClient && reviewedAnthropicMessagesWire(t.cell.upstreamModelId)?.toolChoice === undefined);
    const choice = { type: 'tool', name: 'web_search' };
    const run = await invoke(surface, target, nativeFixture(target.cell, false), false, 'best_effort', { tool_choice: choice });
    assert.ok(run.ok, JSON.stringify(run.error));
    assert.deepEqual(run.requests[0].body.tool_choice, choice);
    assert.deepEqual(run.requests[0].body.tools, target.expected);
    const refused = targets.find(t => t.client === messages && t.cell.dialect === messages
      && reviewedAnthropicMessagesWire(t.cell.upstreamModelId)?.toolChoice === 'refused');
    for (const route of [refused, targets.find(t => t.client === messages && t.host === 'deepseek_web_search')]) {
      const rejected = await invoke(surface, route, undefined, false, 'best_effort', { tool_choice: choice });
      assert.ok(!rejected.ok && !rejected.requests.length);
    }
  });

  for (const [client, dialect] of [[responses, chat], [messages, chat], [messages, messages]]) {
    test(`${surface} carries search history without enabling new searches from ${client} to ${dialect}`, async () => {
      const target = targets.find(t => t.client === client && (t.host ?? t.cell.dialect) === (dialect === chat ? 'deepseek_web_search' : dialect));
      const next = { role: 'user', content: 'Summarise the result.' };
      const prior = client === messages ? { role: 'assistant', content: [
        { type: 'server_tool_use', id: 'ws_old', name: 'web_search', input: { query } },
        { type: 'web_search_tool_result', tool_use_id: 'ws_old', content: [{ type: 'web_search_result', ...citation, encrypted_content: 'private', page_age: null }] },
      ] } : { type: 'web_search_call', id: 'ws_old', status: 'completed', action: { type: 'search', query, sources: [{ type: 'url', url: uri }] } };
      const input = { tools: undefined, [client === messages ? 'messages' : 'input']: [...history, prior, next] };
      const run = await invoke(surface, target, nativeFixture(target.cell, false), false, 'best_effort', input);
      assert.ok(run.ok, JSON.stringify(run.error));
      const upstream = run.requests[0].body;
      assert.ok(!upstream.tools?.length);
      const assistant = JSON.stringify(upstream.messages.find(m => m.role === 'assistant'));
      assert.ok(assistant.includes(query) && assistant.includes(uri) && !/ws_old|private/u.test(assistant), assistant);
      const report = surface === 'gateway' ? run.fidelityReport : run.decisions.at(-1);
      const historyLoss = report.degradations.find(d => d.path === '$.input' && d.target === 'assistant_text');
      assert.equal(historyLoss?.code, translated);
      assert.ok(!report.degradations.some(d => d.path === '$.tools'));
      const strict = await invoke(surface, target, undefined, false, 'strict', input);
      assert.ok(!strict.ok && !strict.requests.length);
    });
  }
}
