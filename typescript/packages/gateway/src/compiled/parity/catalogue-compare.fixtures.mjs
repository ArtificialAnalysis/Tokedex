// Keep this comparison independent of the embedded drivers. Their only job
// is to observe the public SDK and the transport, including failed attempts.
import assert from 'node:assert/strict';
import { isDeepStrictEqual as equal } from 'node:util';
import { normalizeContext, normalizeResult } from '../../../../sdk/src/parity.fixtures.js';
import { checks, languages } from '../../../../../../conformance/parity/compatibility/inventory.mjs';
import { refusalMismatch } from './catalogue-errors.fixtures.mjs';

function difference(expected, actual, path) {
  if (equal(expected, actual)) return;
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object') {
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      const where = difference(expected[key], actual[key], path + '.' + key);
      if (where) return where;
    }
  }
  return path;
}

function decision(report) {
  if (!report) return;
  const { policy, fidelity, providerProfileId, degradations, issues } = report;
  return { policy, fidelity, providerProfileId, degradations, issues: issues ?? [] };
}

const omissions = new Set([
  'provider.degradation.response.encrypted_reasoning_omitted',
  'provider.degradation.anthropic.thinking_signature_omitted',
  'provider.degradation.anthropic.redacted_thinking_omitted',
  'provider.degradation.chat.block_order_changed',
  'provider.degradation.chat.reasoning_echo_omitted',
]);
// What a report says of the answer itself: a loss, or a note that leaves the
// fidelity native. An embedded caller hears of either in the same place.
const ofAnswer = ['provider.degradation.answer.', 'provider.answer.'];
const reported = (code) => omissions.has(code) || ofAnswer.some((prefix) => code?.startsWith(prefix));

// For streams the admission callback precedes the response. The opening
// header can already name a history omission. Check it in the final report.
// The complete event-by-event comparison also checks its position and values.
function compareDecision(expected, actual, result) {
  const admitted = actual.decisions.at(-1);
  if (!admitted || admitted.policy !== expected.applied) return 'effective policy';
  const events = Array.isArray(result) ? result : undefined;
  const projected = [...expected.codes, ...(expected.report?.issues ?? []).map(({ code }) => code)].some(reported);
  if (actual.projections.length !== Number(projected && !events)) return 'response omission callback';
  const header = expected.report;
  const visible = actual.projections[0] ?? admitted;
  if (header) {
    if (projected && events) {
      const report = events
        .map((event) => event['x-tokedex-fidelity-v1'] ?? event.response?.['x-tokedex-fidelity-v1'])
        .filter(Boolean)
        .at(-1);
      if (
        !report ||
        report.policy !== header.policy ||
        !header.degradations.every((d) => report.degradations.some((other) => equal(d, other)))
      )
        return 'missing terminal disclosure';
    } else {
      const where = difference(decision(header), decision(visible), 'decision');
      if (where) return where;
    }
  } else if (visible.degradations.length || visible.issues?.length || visible.fidelity !== 'native')
    return 'unexpected disclosure';
  const final = events
    ?.flatMap((event) => event['x-tokedex-fidelity-v1'] ?? event.response?.['x-tokedex-fidelity-v1'] ?? [])
    .at(-1);
  const codes = (final ?? visible).degradations.map((d) => d.code);
  if (!equal([...codes].sort(), [...expected.terminal].sort())) return 'terminal disclosure';
}

// Identity normalisation checks pairing, but a fresh, unrelated ID would
// also normalise. Require an opaque continuation handle before that step.
export function searchHandleMismatch(raw, reply) {
  const calls = raw?.content?.filter((p) => p.type === 'server_tool_use' && p.name === 'web_search');
  if (!calls?.length || reply.choices) return;
  const actions = (reply.output ?? reply.content ?? []).filter(
    (p) => p.type === 'web_search_call' || (p.type === 'server_tool_use' && p.name === 'web_search'),
  );
  if (actions.length !== calls.length || new Set(actions.map((p) => p.id)).size !== calls.length ||
    actions.some((p) => !/^srvtoolu_tokedex_v1_[A-Za-z0-9_-]+$/u.test(p.id) || calls.some((c) => p.id === c.id)))
    return 'missing protected search handle';
}

export function compare(reference, actual) {
  const issues = [];
  if (reference.issue) return ['gateway assertion'];
  if (actual.id !== reference.id) return ['wrong case'];
  const upstream = difference(reference.requests, actual.requests, 'provider');
  if (upstream) issues.push(upstream);
  if (reference.turns.length !== actual.turns.length) issues.push('number of turns');
  if (reference.handle && !actual.handle) issues.push('missing client tool handle');
  const context = normalizeContext(reference);
  let count = 0;
  for (const [i, g] of reference.turns.entries()) {
    const s = actual.turns[i];
    if (!s) break;
    const add = (detail) => {
      if (detail) issues.push('turn ' + (i + 1) + ' ' + detail);
    };
    count += g.attempts.length;
    if (s.count !== count) add('attempts');
    if (s.decisions.length !== g.attempts.length) add('admission count');
    if (
      !equal(
        g.policies,
        s.decisions.map((d) => d.policy),
      )
    )
      add('attempt policies');
    if (reference.steps[i].fidelity === 'strict' && s.decisions.some((d) => d.policy !== 'strict'))
      add('strict weakened');
    if (g.gap) continue;
    if (s.ok !== g.ok) {
      add('outcome');
      continue;
    }
    if (!g.ok) {
      add(refusalMismatch(g, s.error));
      if (!g.attempts.length && s.served.length) add('served after refusal');
      continue;
    }
    if (!equal(s.served, [g.served])) add('serving deployment');
    if (reference.searchProof) add(searchHandleMismatch(reference.upstream.at(-1).json, s.result));
    const result = normalizeResult(s.result, context);
    add(compareDecision(g, s, result));
    add(difference(g.result, result, 'reply'));
  }
  return issues;
}

// Matching refusals are not proof that an approved translation worked.
function searchOmissionIssue({ searchOmission, member }, { turns }) {
  const [turn] = turns;
  if (searchOmission.refused) {
    if (turn?.ok || turn?.status !== 422 || !equal(turn.attempts, [])) return 'expected a pre-dispatch search refusal';
  } else if (!turn?.ok || !equal(turn.attempts, [member.deploymentId]) ||
      turn.applied !== 'best_effort' || !turn.terminal.includes(searchOmission.disclosure)) {
    return 'expected an admitted and disclosed search translation';
  }
}

// Compare ID sets in both directions. Reordered files, reruns, extra
// results and stale files cannot fill a missing coordinate.
export function reconcile(expected, results, drivers = languages) {
  const want = new Set(expected.map((r) => r.id));
  assert.equal(want.size, expected.length, 'duplicate expected case');
  const index = {};
  for (const language of ['gateway', ...drivers]) {
    const data = results[language];
    assert.ok(Array.isArray(data), 'missing ' + language + ' results');
    const have = new Map();
    for (const r of data) {
      assert.ok(want.has(r.id), language + ' unexpected ' + r.id);
      assert.ok(!have.has(r.id), language + ' duplicate ' + r.id);
      have.set(r.id, r);
    }
    for (const id of want) assert.ok(have.has(id), language + ' missing ' + id);
    index[language] = have;
  }
  return expected.flatMap((row) => {
    const reference = index.gateway.get(row.id);
    assert.equal(reference.origin, row.origin, 'wrong reference origin');
    const entries = checks(row);
    if (row.also || reference.checks)
      assert.deepEqual(Object.keys(reference.checks ?? {}), entries.map((r) => r.id), 'wrong shared checks');
    const results = drivers.map((language) => ({
      language,
      issues: compare(reference, index[language].get(row.id)),
    }));
    return entries.map((check) => {
      const issue = check.searchOmission ? searchOmissionIssue(check, reference) : reference.checks?.[check.id];
      if (reference.checks) assert.ok(issue === null || (typeof issue === 'string' && issue.length), 'invalid check');
      return {
        row: check,
        reference: issue ? { ...reference, issue } : reference,
        results: issue ? results.map(({ language }) => ({ language, issues: ['gateway assertion'] })) : results,
      };
    });
  });
}
