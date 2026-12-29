// The HTTP result and the exact request/answer at each provider boundary.
// Compare these independently. A shared admission decision is not evidence
// that the SDK sent the request, preserved the result or disclosed a loss.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { deploymentOperation, memberSlice } from '@tokedex/provider-configuration/group-operations';
import { getInstalledRouterPlan, getInstalledComposition } from '@tokedex/provider-runtime-assets/trusted-composition';
import { resolveCompiledEndpoint } from '@tokedex/engine';
import { reassembleStream } from '@tokedex/llm-replay';
import {
  observed,
  replay,
  replayWires,
  outputLimited,
  limitedReply,
  lookupRecording,
  search,
  checkLosses,
} from '../../../../../../conformance/parity/compatibility/recordings.mjs';
import {
  nativeCallId,
  verifyArguments,
  verifyResult,
} from '../../../../../../conformance/parity/compatibility/semantics.mjs';
import { hostedReply } from '../../../../../../conformance/parity/compatibility/hosted.mjs';
import { chatHistory, firstStep } from '../../../../../../conformance/parity/compatibility/requests.mjs';
import { usageCollector, replayUsage, matchesUsage } from '../../../../../../conformance/parity/compatibility/usage.mjs';
import {
  targets, arrangeFallback, toolTurns, checks,
} from '../../../../../../conformance/parity/compatibility/inventory.mjs';
import {
  normalizeResult,
  normalizeContext,
  normalizeUpstreamRequest,
  replayResponse,
} from '../../../../sdk/src/parity.fixtures.js';
import { fixtureCredentials } from './authority.fixtures.js';
import {
  checkPayload,
  verifyControl,
  verifyDisabled,
  verifyState,
  verifySearchRequest,
  verifySearchResult,
} from '../../../../../../conformance/parity/compatibility/assertions.mjs';
import { echoRefusal, refusalProof, verifyEchoRefusal } from '../../../../../../conformance/parity/compatibility/refusals.mjs';
import { searchHandleMismatch } from './catalogue-compare.fixtures.mjs';
import { loopback } from './loopback.fixtures.mjs';

const plan = getInstalledRouterPlan();
const justifyRefusal = refusalProof(plan.input);
const { modelMetadata } = getInstalledComposition();
const deployments = plan.input.deployments;
export const credentials = fixtureCredentials(plan.input, 'offline-parity');
// Mint a disposable test identity locally. No credential from the test
// process is consulted and token exchanges never leave the replay port.
export const issuers = new Set();
for (const d of deployments) {
  const auth = deploymentOperation(d).authProfile;
  if (auth?.type !== 'oauth2-jwt-bearer') continue;
  if (!issuers.size) {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    credentials[d.credentialResolverRef.reference] = JSON.stringify({
      type: 'service_account',
      private_key_id: 'fixture',
      client_email: 'fixture@offline.example',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    });
  }
  issuers.add(auth.tokenEndpoint);
}
export const token = () => Response.json({ access_token: 'fixture-token', expires_in: 3600, token_type: 'Bearer' });
const recorded = new Map();
const policyHeader = 'x-tokedex-fidelity-policy';
const receiptHeader = 'x-tokedex-fidelity-v1';
const patch = 'line one\nline two';
const content = 'tool-result-872';

function provider(d) {
  const id = d.deploymentId;
  if (!recorded.has(id)) {
    const wire = deploymentOperation(d).providerDialectId.split('.')[1];
    const origin = d.slots
      ? resolveCompiledEndpoint(
          { deployment: d, tenantId: plan.input.tenantId },
          { resolve: (_, ref) => credentials[ref.reference] },
        ).origin
      : d.providerApiOrigin;
    recorded.set(id, {
      id,
      wire,
      origin,
      provider: d.providerId,
      providerApi: d.providerApiId,
      model: d.upstreamModelId,
      text: lookupRecording(deployments, d, wire, 'text'),
      tool: lookupRecording(deployments, d, wire, 'tool'),
    });
  }
  return recorded.get(id);
}
export function inventory() {
  const data = targets(plan.input, plan.modelGroups, (id) => modelMetadata.variants(id), provider);
  for (const row of data.paths)
    row.hosted =
      row.member?.providerId === search[row.api].provider && row.member.upstreamModelId === search[row.api].raw.model;
  return data;
}
function continuation(c, step, result) {
  const { api } = c.t;
  const reply =
    c.form === 'stream' ? reassembleStream(api === 'chat' ? 'chat-completions' : api, result.text) : result.result;
  const custom = c.task === 'custom';
  const call =
    reply.output?.find((i) => i.type === (custom ? 'custom_tool_call' : 'function_call')) ??
    reply.content?.find((i) => i.type === 'tool_use') ??
    reply.choices?.[0]?.message.tool_calls?.[0];
  const fn = call?.function ?? call?.custom ?? call;
  assert.equal(fn?.name, custom ? 'patch' : 'read_note', 'client tool name');
  if (custom) assert.equal(fn.input, patch, 'literal tool input');
  else verifyArguments(fn);
  const id = call.call_id ?? call.id;
  assert.ok(id, 'tool call ID');
  const body = structuredClone(step.body);
  delete body.tool_choice;
  if (api === 'messages')
    body.messages.push(
      { role: 'assistant', content: reply.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
    );
  if (api === 'chat') body.messages.push(chatHistory(reply.choices[0].message, c.form === 'stream'), { role: 'tool', tool_call_id: id, content });
  if (api === 'responses')
    body.input.push(...reply.output, {
      type: custom ? 'custom_tool_call_output' : 'function_call_output',
      call_id: id,
      output: content,
    });
  return { step: { ...step, body }, id };
}
function providerAnswer(c, port, next, onBody) {
  const { task } = c;
  const call =
    next || !toolTurns.has(task)
      ? undefined
      : task === 'custom'
        ? {
            name: 'patch',
            args: { input: patch },
            ...(port.body.tools?.some((tool) => tool.type === 'custom') ? { input: patch } : {}),
          }
        : { name: 'read_note', args: { note: 'proof' } };
  const answer =
    task === 'json-object' || task === 'json-schema' ? JSON.stringify({ note: 'response-873' }) : 'response-873';
  return replay(
    task === 'late-error' ? { ...port, interruptAfter: 'response-873' } : { ...port, task },
    answer,
    call,
    Number(next),
    onBody,
  );
}

async function storeResponse(response, late) {
  const headers = Object.fromEntries(response.headers),
    type = headers['content-type'] ?? '';
  if (type.includes('application/json')) return { json: await response.json() };
  const reader = late ? response.body.getReader() : null;
  const bytes = Buffer.from(late ? (await reader.read()).value : await response.arrayBuffer());
  if (late) await assert.rejects(reader.read(), /secret-upstream-detail/);
  const payload = type.includes('text/event-stream')
    ? { text: bytes.toString() }
    : { headers, base64: bytes.toString('base64') };
  return late ? { ...payload, disconnectAtByte: bytes.length } : payload;
}

class Reference {
  logs = new Map();
  metering = usageCollector();
  available(d) {
    return this.current.ready.has(d.deploymentId);
  }
  async exchange(url, init) {
    if (issuers.has(String(url))) return token();
    const ctx = this.current;
    const { case: c } = ctx;
    try {
      const options = c.ready.map(provider);
      const port = observed({ pool: [{ members: options }], ids: options.map((d) => d.id) }, url, init);
      const { d } = port;
      ctx.attempts.push(d.id);
      ctx.wire = d.wire;
      const actual = normalizeUpstreamRequest({
        url: String(url),
        method: init.method,
        headers: init.headers,
        body: port.body,
      });
      ctx.requests.push(actual);
      if (replayWires.has(d.wire))
        for (const { task } of checks(c))
          checkPayload(port.body, ctx.follow ? (task === 'custom' ? 'custom' : 'tools') : task, d, ctx.steps.at(-1).body);
      if (ctx.follow) {
        const member = c.ready.find((m) => m.deploymentId === d.id);
        verifyResult(port.body, ctx.originalId, member, c.task === 'custom' ? patch : undefined);
      }
      const hosted = c.task.startsWith('search-');
      const fixture = search[c.t.api];
      const controlled = hosted && d.provider === fixture.provider && d.model === fixture.raw.model && d.wire === 'chat-completions';
      if (hosted) verifySearchRequest(c.task, port.body, controlled ? undefined : d);
      let exchange;
      // A history turn retries the original deployment for a short outage.
      // This controlled outage outlasts its retry window, forcing a new member.
      if (
        !ctx.follow &&
        c.retry &&
        (c.kind === 'fallback' ? d.id !== c.member.deploymentId : ctx.attempts.length <= c.failures)
      )
        exchange = { status: 503, headers: { 'retry-after': '60' }, json: { error: { message: 'unavailable' } } };
      else if (hosted) {
        // Only the member reached after admission and any injected outage
        // can supply a reply. Never borrow the primary's recording on retry.
        const raw = controlled ? fixture.raw : hostedReply(d, port.body);
        ctx.search = { raw, d, controlled };
        if (raw) {
          ctx.replayed = replayUsage(d.wire, raw, false);
          exchange = { json: raw };
        } else {
          // A deliberate, non-retryable rejection lets the three SDKs
          // compare dispatch and error handling without inventing an answer.
          exchange = { status: 400, json: { error: { message: 'No recorded search answer' } } };
        }
      } else {
        try {
          const response = providerAnswer(c, port, !!ctx.follow, (body) => {
            if (!ctx.follow && toolTurns.has(c.task)) ctx.originalId = nativeCallId(body);
            ctx.replayed = replayUsage(d.wire, body, port.stream);
          });
          exchange = await storeResponse(response, c.task === 'late-error');
        } catch (err) {
          if (err.status !== 'untested') throw err;
          // Admission and the outgoing request remain observable. A missing
          // answer cannot supply successful delivery evidence for this path.
          ctx.gap = err.message;
          exchange = { status: 400, json: { error: { message: 'No recorded answer' } } };
        }
      }
      ctx.upstream.push(exchange);
      return replayResponse(exchange);
    } catch (error) {
      ctx.failure = error;
      return Response.json({ error: { message: 'unexpected replay exchange' } }, { status: 400 });
    }
  }
}

function readTurn(ctx, result, state) {
  const requestId = result.headers['x-tokedex-request-id'];
  const log = state.logs.get(requestId);
  const usage = state.metering.take(requestId);
  const attempts = ctx.attempts.slice(ctx.offset);
  ctx.offset = ctx.attempts.length;
  // One exchange can carry several assertions. Check them independently
  // so a bad citation cannot hide a correct answer, or vice versa.
  let turn;
  for (const c of checks(ctx.case)) {
    try {
      const checked = checkTurn(c, ctx, result, log, usage, attempts);
      turn ??= checked;
      if (ctx.checks) ctx.checks[c.id] = null;
    } catch (error) {
      if (!ctx.checks) throw error;
      ctx.checks[c.id] = error.message?.slice(0, 250) || 'gateway assertion failed';
    }
  }
  ctx.replayed = undefined;
  return turn;
}

function checkTurn(c, ctx, result, log, usage, attempts) {
  const { headers, status, ok, error } = result;
  const served = headers['x-tokedex-deployment'];
  const applied = headers[policyHeader];
  const report = JSON.parse(headers[receiptHeader] ?? 'null');
  const codes = (report?.degradations ?? []).map((x) => x.code);
  if (ctx.failure) throw ctx.failure;
  if (!attempts.length) assert.ok(!usage, 'usage before dispatch');
  if (ok && ctx.replayed) assert.ok(matchesUsage(ctx.replayed, usage), 'terminal usage differs from provider');
  assert.equal(new Set(attempts).size, attempts.length, 'duplicate provider attempt');
  if (c.t.router && log?.modelGroupAdmissions) {
    const candidates = log.modelGroupAdmissions
      .flatMap((a) => a.members ?? [])
      .filter((m) => c.ready.some((d) => d.deploymentId === m.deploymentId));
    for (const id of attempts)
      assert.ok(
        candidates.some((m) => m.deploymentId === id),
        'attempt to excluded candidate',
      );
    for (const m of candidates) {
      if (c.mode === 'strict') assert.deepEqual(m.degradations, [], 'strict candidate has a loss');
      const group = c.t.pool.find((p) => p.group.deploymentIds.includes(m.deploymentId)).group;
      for (const code of m.degradations)
        assert.ok(
          memberSlice(group, c.ready.find((d) => d.deploymentId === m.deploymentId)).fidelityAdmission.degradationDecisions.some((d) => d.resultContract.reportCode === code),
          'unapproved candidate loss',
        );
    }
  }
  if (c.t.router && ['rank', 'exclude', 'fallback'].includes(c.task)) {
    for (const [i, id] of attempts.entries()) {
      assert.equal(id, c.ordered[i]?.deploymentId, 'ranked candidate');
    }
  }
  if (c.effort) {
    // Independently predict the full-pool winner and every isolated order.
    // A plausible refusal cannot hide a member missing its own binding.
    const expected = c.unranked ? [] : c.kind === 'pool' ? c.ordered.slice(0, 1) : c.ready;
    assert.deepEqual(attempts, expected.map((d) => d.deploymentId), 'effort-specific routing order');
  }
  if (c.kind === 'pool' && c.retry && !ctx.follow) {
    const order = c.ordered.map(d => d.deploymentId);
    assert.ok(attempts.every((id, i) => order.includes(id) && (!i || order.indexOf(id) > order.indexOf(attempts[i-1]))),
      'fallback outside the ranked catalogue or in the wrong order');
    if (ok) assert.equal(attempts.length, c.failures + 1, 'missing pool fallback');
  }
  if (c.kind === 'fallback' && !ctx.follow) {
    assert.deepEqual(attempts, c.attempts, 'fallback must reach each admitted member in rank order');
    assert.ok(attempts.length <= c.t.router.maxRequestNativeAttempts, 'router attempt ceiling');
  }
  const policies = attempts.map((id) => {
    const group = c.t.group ?? c.t.pool.find((p) => p.group.deploymentIds.includes(id)).group;
    const { requestModes } = memberSlice(group, c.ready.find((d) => d.deploymentId === id)).fidelityAdmission;
    return c.mode === 'best_effort' && !requestModes.includes(c.mode) ? 'strict' : c.mode;
  });
  if (ctx.gap) return { gap: ctx.gap, attempts, policies };
  // A failed provider attempt cannot borrow a successful retry's controls or disclosures.
  if (c.retry && !ctx.follow) {
    for (const [i, id] of attempts.entries()) {
      if (id === served) continue;
      const group = c.t.pool.find((p) => p.group.deploymentIds.includes(id)).group;
      const member = log?.modelGroupAdmissions?.flatMap((a) => a.members ?? []).find((m) => m.deploymentId === id);
      assert.ok(member, 'missing admission for failed attempt');
      const evidence = { applied: policies[i], served: id, disclosures: member.degradations };
      const native = ctx.requests[i].body;
      const deployment = c.ready.find((d) => d.deploymentId === id);
      verifyControl(native, c.task, evidence, provider(deployment).wire, ctx.steps.at(-1).body);
      verifyState(c.task, native, group, evidence, memberSlice(group, deployment));
    }
  }
  if (ok) {
    assert.ok(log && served && log.deploymentId === served && attempts.at(-1) === served, 'serving receipt');
    const group = c.t.group ?? c.t.pool.find((p) => p.group.deploymentIds.includes(served)).group;
    assert.equal(applied, policies.at(-1), 'effective policy');
    const slice = memberSlice(group, c.ready.find((d) => d.deploymentId === served));
    const losses = JSON.parse(headers[receiptHeader] ?? 'null')?.degradations ?? [];
    checkLosses(losses, c.t, group, applied, ctx.steps.at(-1).body, slice);
    if (Array.isArray(result.result))
      for (const data of result.result) {
        const final = data[receiptHeader] ?? data.response?.[receiptHeader];
        if (final) checkLosses(final.degradations, c.t, group, applied, ctx.steps.at(-1).body, slice);
      }
    const native = ctx.requests.at(-1).body;
    const evidence = { applied, served, disclosures: log.fidelityDegradations ?? codes };
    if (!ctx.follow) {
      if (c.task.startsWith('search-')) {
        const { raw, d, controlled } = ctx.search;
        assert.equal(d.id, served, 'hosted search reply from the wrong deployment');
        assert.equal(searchHandleMismatch(raw, result.result), undefined);
        const outcome = verifySearchResult(c.t.api, c.task, evidence.disclosures, result.result, raw, controlled ? undefined : d);
        assert.ok(['pass', 'external'].includes(outcome), 'unverified search result');
        (ctx.searchProof ??= {})[c.id] = controlled ? 'controlled' : outcome === 'external' ? 'provider limitation' : 'captured';
      } else {
        verifyControl(native, c.task, evidence, ctx.wire, ctx.steps.at(-1).body);
        verifyState(c.task, native, group, evidence, slice);
        if (outputLimited(c.task, ctx.wire)) limitedReply(c.t.api, result.text);
        if (c.task === 'reasoning-disabled')
          verifyDisabled(
            { efforts: c.t.router ? c.t.pool.find((p) => p.group === group).efforts : c.t.efforts },
            native,
          );
      }
    }
    if (c.kind === 'fallback' && !ctx.follow) {
      assert.equal(served, c.member.deploymentId, 'fallback served a different member');
      if (!c.unavailable) assert.equal(attempts.length, c.failures + 1, 'missing fallback');
    }
    if (!toolTurns.has(c.task) || ctx.follow) {
      if (!c.task.startsWith('search-')) assert.ok(result.text.includes('response-873'), 'terminal reply');
    }
    assert.notEqual(c.task, 'late-error', 'late error went missing');
  } else if (ctx.search && !ctx.search.raw) {
    assert.equal(attempts.length, c.failures + 1, 'additional attempt after controlled search rejection');
    assert.equal(status, 400, 'missing hosted search recording must end with the controlled rejection');
    assert.equal(error.code, 'invalid_request');
    (ctx.searchProof ??= {})[c.id] = 'request only';
  } else if (!attempts.length) {
    if (c.task === 'no-credentials' || c.unranked) {
      assert.equal(status, 404);
      assert.equal(error.code, 'model_not_found');
    }
    else {
      assert.equal(status, 422, 'incompatible request requires a precise refusal');
      const target = {
        api: c.t.api,
        groups: c.t.group ? [c.t.group] : c.t.pool.map((p) => p.group),
        ready: c.ready.map((d) => d.deploymentId),
        ranked: c.t.router ? c.ordered.map((d) => d.deploymentId) : undefined,
      };
      const step = ctx.steps.at(-1);
      if (ctx.follow && error.message === echoRefusal) {
        const [first] = ctx.turns;
        assert.ok(c.kind === 'direct' && ['tools', 'named', 'required'].includes(c.task) && first.ok);
        verifyEchoRefusal(
          { api: c.t.api, group: c.t.group, ready: target.ready, wire: ctx.wire, id: c.member.deploymentId },
          { sent: step.fidelity, applied: first.applied, served: first.served, attempts: ctx.attempts, http: status },
          step.body,
          error,
        );
      } else {
        justifyRefusal(target, c.task, error, { ...step.body, stream: c.form === 'stream' }, step.fidelity);
        if (ctx.follow) {
          assert.ok(
            ['named', 'required'].includes(c.task) &&
              error.message.includes('toolChoice') &&
              deploymentOperation(c.ready.find((d) => d.deploymentId === ctx.attempts.at(-1))).requiresExplicitToolChoice,
            'unexpected follow-up refusal',
          );
        }
      }
    }
  } else if (c.retry && status === 503) {
    assert.equal(error?.code, 'provider_unavailable', 'retryable outage lost its cause');
    // A full pool may have only one compatible deployment. The batch
    // must prove the remaining pool refuses the unchanged request below.
    if (c.kind === 'pool') assert.equal(attempts.length, c.failures);
    else assert.ok(c.kind === 'fallback' && !c.attempts.includes(c.member.deploymentId), 'missed an admitted fallback');
  } else if (c.task === 'late-error') {
    assert.equal(attempts.length, c.attempts?.length ?? 1, 'retried after stream output');
    assert.ok(error, 'lost terminal error');
  } else {
    assert.equal(attempts.length, c.attempts?.length ?? 1);
    assert.ok(
      error?.code === 'unsupported' && /losing required state/.test(error.message),
      'unexpected provider failure',
    );
  }
  return {
    ok,
    status,
    attempts,
    policies,
    served,
    applied,
    codes,
    report,
    terminal: log?.fidelityDegradations ?? [],
    usage,
    ...(ok ? { result: result.result } : { error }),
  };
}

export async function reference() {
  const state = new Reference();
  const server = await loopback(credentials, state);
  async function execute(rows) {
    const records = rows.map((c) => ({
      case: c,
      // The reference inputs can originate in a different worker.
      ready: new Set(c.ready.map((d) => d.deploymentId)),
      checks: c.also ? {} : undefined,
      attempts: [],
      offset: 0,
      requests: [],
      upstream: [],
      steps: [firstStep(c)],
      turns: [],
    }));
    let pending = records;
    while (pending.length) {
      const results = await server.run(
        pending.map((r) => r.steps.at(-1)),
        (i) => (state.current = pending[i]),
      );
      const next = [];
      for (const [i, ctx] of pending.entries()) {
        const result = results[i];
        try {
          const turn = readTurn(ctx, result, state);
          if (!turn) continue;
          ctx.turns.push(turn);
          if (turn.ok && toolTurns.has(ctx.case.task) && !ctx.follow) {
            ctx.follow = continuation(ctx.case, ctx.steps[0], result);
            ctx.steps.push(ctx.follow.step);
            next.push(ctx);
          }
        } catch (e) {
          ctx.issue = e.message.slice(0, 250);
        }
      }
      state.logs.clear();
      pending = next;
    }
    return records.map(({ case: c, steps, turns, upstream, requests, issue, gap, follow, checks, searchProof }) => {
      const generatedClocks = ['created_at', 'completed_at'];
      const norm = normalizeContext({ upstream, generatedClocks });
      return {
        id: c.id,
        origin: c.origin,
        kind: c.kind,
        depth: c.failures,
        unavailable: c.unavailable,
        ready: c.ready.map((d) => d.deploymentId),
        providerApis: c.ready.map((d) => d.providerApiId),
        // Use the committed corpus's marker. Each SDK substitutes its own
        // first reply's tool ID when sending the follow-up.
        steps: follow ? [steps[0], {
          ...steps[1],
          body: JSON.parse(JSON.stringify(steps[1].body, (_, v) => v === follow.id ? '$nativeCallId' : v)),
        }] : steps,
        checks,
        searchProof,
        upstream,
        requests,
        issue,
        gap,
        generatedClocks,
        handle: follow?.id,
        turns: turns.map((t) => (t.ok ? { ...t, result: normalizeResult(t.result, norm) } : t)),
      };
    });
  }
  return {
    close: server.close,
    async batch(rows) {
      const initial = rows.flatMap((c) => c.kind === 'fallback' ? (c.probes ?? []) : [c]);
      const first = await execute(initial);
      const exhausted = initial.flatMap((c, i) => {
        const firstTurn = first[i].turns[0];
        if (c.kind !== 'pool' || !c.retry || firstTurn?.status !== 503) return [];
        const ready = c.ready.filter(d => !firstTurn.attempts.includes(d.deploymentId));
        return [{ ...c, ready, retry: false, failures: 0, kind: 'remaining', index: i }];
      });
      const controls = await execute(exhausted);
      for (const [i, control] of controls.entries()) {
        const result = first[exhausted[i].index];
        const turn = control.turns[0];
        if (control.issue || turn?.status !== 422 || turn.attempts.length)
          result.issue = control.issue ?? 'missed a compatible pool fallback';
        else result.unavailable = true;
      }
      const seen = new Map();
      const scenario = (c) => [c.t.id, c.t.api, c.mode, c.task, c.form, c.effort].join('/');
      for (const [i, c] of initial.entries()) {
        if (c.kind !== 'primary') continue;
        const key = scenario(c);
        if (!seen.has(key)) seen.set(key, new Set());
        for (const id of first[i].turns[0]?.attempts ?? []) seen.get(key).add(id);
      }
      const fallbacks = rows.filter((c) => c.kind === 'fallback').map((c) => arrangeFallback(c, seen.get(scenario(c))));
      const primary = first.filter((_, i) => rows.includes(initial[i]));
      const byId = new Map([...primary, ...(await execute(fallbacks))].map((row) => [row.id, row]));
      assert.equal(byId.size, rows.length, 'missing or duplicate reference');
      return rows.map((row) => {
        const replay = byId.get(row.id);
        // For the omission controls the gateway received explicit best effort.
        // Supply the SDK only the operation and body, including on tool follow-ups.
        if (row.omitPolicy) replay.steps = replay.steps.map(({ operation, body }) => ({ operation, body }));
        return replay;
      });
    },
  };
}
