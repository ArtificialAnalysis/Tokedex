import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deploymentOperation, memberSlice } from '@tokedex/provider-configuration/group-operations';
import { searchCoverage, verifier } from './catalogue-results.fixtures.mjs';
import { expect, test } from 'vitest';
import {
  targets,
  batches,
  partitions,
  checks,
  focusedCase,
  policies,
  languages,
  arrangeFallback,
} from '../../../../../../conformance/parity/compatibility/inventory.mjs';
import { selection } from '../../../../../../conformance/parity/compatibility/selection.mjs';
import { firstStep, ranking } from '../../../../../../conformance/parity/compatibility/requests.mjs';
import { refusalProof } from '../../../../../../conformance/parity/compatibility/refusals.mjs';
import { replay } from '../../../../../../conformance/parity/compatibility/recordings.mjs';
import { reconcile, compare, searchHandleMismatch } from './catalogue-compare.fixtures.mjs';

test('whole router batches are spread across workers without changing their membership or IDs', () => {
  const direct = { kind: 'direct', failures: 0 };
  const route = [{ kind: 'primary', failures: 0 }, { kind: 'fallback', failures: 1 }];
  const batches = [[0, route], [1, [direct]], [2, route], [3, [direct]]];
  expect(partitions(batches, 2)).toEqual([[batches[0], batches[1]], [batches[2], batches[3]]]);
  expect(partitions(batches.slice(0, 1), 2)).toEqual([[batches[0]], []]);
});

test.each(['hosted-none', 'cached-none'])('%s covers each policy and delivery on a representative and the router pool', (task) => {
  const rows = catalogue(['A', 'B'], ['A', 'B']).filter((r) => r.task === task);
  for (const mode of ['strict', 'best_effort'])
    for (const form of ['create', 'stream']) {
      const selected = rows.filter((r) => r.mode === mode && r.form === form);
      expect(selected.map((r) => r.kind).sort()).toEqual(['direct', 'pool', 'pool']);
      expect(selected.find((r) => r.retry).id).toContain('/' + task + '-fallback/');
      expect(selected.find((r) => r.kind === 'direct').t.id).toBe('A');
    }
});

// A small compiled input independent of the shipped catalogue. Every
// deployment offers the same operation, including a second route to A.
function catalogue(names, members, edit = () => {}, replies = () => ({}), hosted = false, variants) {
  const op = {
    providerDialectId: 'openai.responses',
    fidelityAdmission: { defaultMode: 'best_effort', requestModes: ['strict', 'best_effort'], degradationDecisions: [] },
    effectiveBehaviorBindings: [
      { behaviorContractId: 'function', parameterBindings: [{ parameterId: 'reasoning.effort', parameterDomainId: 'level' }] },
    ],
  };
  const input = {
    behaviorContractDefinitions: [{ behaviorContractId: 'function', capabilityId: 'tools.function-roundtrip' }],
    parameterDomainDefinitions: [{ parameterDomainId: 'level', domain: { values: ['medium'] } }],
    deployments: names.map((deploymentId) => ({
      deploymentId,
      enabled: true,
      providerApiId: 'fixture',
      operations: [structuredClone(op)],
    })),
    deploymentGroups: [...new Set(names.map((n) => n[0]))].map((groupId) => ({
      groupId,
      publicModelId: groupId,
      enabled: true,
      discovery: { listed: true },
      operations: [structuredClone(op)],
      capabilities: ['tools.function-roundtrip', 'streaming.lifecycle'],
      clientDialectId: 'openai.responses',
      routing: { maxTotalNativeAttempts: 2 },
      deploymentIds: names.filter((n) => n[0] === groupId),
    })),
  };
  const router = {
    publicModelId: 'aa/fixture',
    enabled: true,
    maxRequestNativeAttempts: 3,
    clientDialects: [
      { clientDialectId: 'openai.responses', candidates: members.map((groupId) => ({ modelId: groupId, groupId })) },
    ],
    modelGroupStrategy: { strategy: { pipeline: [{ sort: [{ intelligence: 'desc' }] }] } },
  };
  const variant = (id) => [{ effort: 'medium', intelligenceIndex: { value: 100 - id.charCodeAt(0) } }];
  edit(input);
  const data = targets(input, [router], variants ?? variant, replies);
  if (hosted) data.paths.find((p) => p.member).hosted = true;
  return [...batches(data)].flat();
}
const ids = (rows) => rows.map((row) => row.id).sort();

test('router effort probes have a defined fallback depth and each reaches exactly one worker', () => {
  const rows = catalogue(['A', 'B'], ['A', 'B']);
  const pools = rows.filter((row) => row.kind === 'pool' && row.effort);
  expect(pools.length).toBeGreaterThan(0);
  expect(pools.every((row) => row.failures === 0)).toBe(true);
  const groups = partitions(rows.map((row, index) => [index, [row]]), 3);
  expect(ids(groups.flat().flatMap(([, batch]) => batch))).toEqual(ids(rows));
});

test('omitting fidelity probes the best effort contract without adding a deployment dimension', () => {
  const rows = catalogue(['A', 'B', 'C'], ['A', 'B', 'C']);
  expect(new Set(rows.map((r) => r.mode))).toEqual(new Set(['best_effort', 'strict']));
  const omitted = rows.filter((r) => r.omitPolicy);
  expect(omitted.map((r) => [r.task, r.form])).toEqual([
    ['tools', 'create'],
    ['fallback', 'create'],
    ['fallback', 'stream'],
  ]);
  for (const row of omitted) {
    expect(row.mode).toBe('best_effort');
    expect(rows.some((r) => r.id + '/omitted-policy' === row.id)).toBe(true);
  }
});

test.each(['openai.responses', 'openai.chat-completions', 'anthropic.messages'])(
  'omitted %s search requires an approved translation even when the Group alone advertises one first',
  (clientDialectId) => {
    const rows = catalogue(['A', 'B', 'C', 'D'], [], (input) => {
      for (const [i, group] of input.deploymentGroups.entries()) {
        group.clientDialectId = clientDialectId;
        const rule = {
          clientDialectId,
          degradationId: i === 0 ? 'translate-hosted-web-search-explicit' : 'translate-hosted-web-search',
          when: { canonicalPath: '$.tools' },
          action: 'approximate',
          resultContract: { reportCode: 'fixture.search' },
        };
        const rules = [rule];
        if (clientDialectId === 'openai.responses') rules.push({
          ...rule, degradationId: 'translate-cached-web-search', resultContract: { reportCode: 'fixture.cached' },
        });
        memberSlice(group, input.deployments[i]).fidelityAdmission.degradationDecisions.push(...rules);
        const member = deploymentOperation(input.deployments[i]).fidelityAdmission;
        if (i > 0) member.degradationDecisions.push(...rules);
        if (i === 1) member.requestModes = ['strict'];
      }
    });
    const omitted = rows.filter((r) => r.omitPolicy && ['search', 'cached'].includes(r.task));
    expect(omitted.map((r) => [r.t.id, r.task, r.mode, r.form, r.searchOmission])).toEqual([
      ['A', 'search', 'best_effort', 'create', { refused: true }],
      ['C', 'search', 'best_effort', 'create', { disclosure: 'fixture.search' }],
      ...(clientDialectId === 'openai.responses'
        ? [['C', 'cached', 'best_effort', 'create', { disclosure: 'fixture.cached' }]] : []),
    ]);
    // A matching 422 from every SDK is only correct on the Group-only binding.
    for (const row of omitted) {
      const [ref, sdk] = refused(row.id);
      ref.origin = row.origin;
      ref.steps[0].fidelity = 'best_effort';
      ref.turns[0].error.message = sdk.turns[0].error.message = 'cannot preserve the requested web search';
      const all = { gateway: [ref], ...Object.fromEntries(languages.map((l) => [l, [sdk]])) };
      const [result] = reconcile([row], all);
      const expected = row.t.id === 'A' ? [] : ['gateway assertion'];
      for (const check of result.results) expect(check.issues).toEqual(expected);
    }
  },
);

test('a focused run checks a single shared assertion and only probes the required fallback predecessors', () => {
  const rows = catalogue(['A', 'B', 'C'], ['A', 'B', 'C']);
  const rank = rows.flatMap(checks).find((r) => r.task === 'rank');
  const chosen = focusedCase(rows, rank.id);
  expect(checks(chosen).map((r) => r.id)).toEqual([rank.id]);
  expect(focusedCase(rows, rank.id.slice(0, -1))).toBeUndefined();
  const fallback = rows.find((r) => r.kind === 'fallback' && r.member.deploymentId === 'B' && !r.effort);
  const selected = focusedCase(rows, fallback.id);
  expect(selected.probes.map((r) => r.member.deploymentId)).toEqual(['A', 'B']);
  expect(selected.probes.every((r) => r.kind === 'primary' && r.mode === fallback.mode)).toBe(true);
});

test('a manual SDK selection never narrows the goldens or an automatic run', () => {
  const one = ['--catalogue', '--case', 'gateway/example', '--language', 'python'];
  const manual = { CI: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch' };
  expect(selection(one, manual)).toEqual({
    drivers: ['python'], catalogue: true, goldens: false, filter: 'gateway/example',
  });
  expect(selection(['--case=gateway/example'], {}).drivers).toEqual(languages);
  expect(selection([], {})).toMatchObject({ drivers: languages, catalogue: true, goldens: true });
  expect(() => selection(one, { ...manual, GITHUB_EVENT_NAME: 'merge_group' })).toThrow('Automatic CI');
  expect(() => selection(['--goldens', '--case=x'], {})).toThrow('catalogue');
  expect(() => selection(['--language=python'], {})).toThrow('requires --case');
  expect(() => selection(['--case=x', '--language=unknown'], {})).toThrow('Unknown SDK');
  expect(() => selection(['--case='], {})).toThrow('non-empty');
  expect(() => selection([...one, '--case=another'], {})).toThrow('Duplicate');
});

test('one full-pool call checks ranking and reasoning per delivery without sharing any fallback or deployment', () => {
  const rows = catalogue(['A', 'B'], ['A', 'B']);
  for (const mode of policies) {
    for (const form of ['create', 'stream']) {
      const base = form === 'create' ? 'buffered' : 'stream';
      const requests = rows.filter((r) => !r.retry && !r.effort && r.mode === mode && r.form === form && r.kind === 'pool'
        && [base, 'rank', 'reasoning'].includes(r.task));
      expect(requests).toHaveLength(1);
      expect(requests[0].also.map((r) => r.task).sort()).toEqual(['rank', 'reasoning']);
    }
  }
  expect(rows.filter((r) => r.also && r.kind !== 'pool')).toEqual([]);
});

test('recorded call IDs stay unique without changing follow-up usage across batch boundaries', async () => {
  const d = {
    wire: 'messages',
    provider: 'fixture',
    model: 'sample',
    tool: { content: [{ type: 'tool_use', id: 'x' }] },
    text: { content: [{ type: 'text', text: 'done' }], usage: {} },
  };
  const ids = new Set();
  const tokens = new Set();
  // Cross a base-36 digit boundary, as happens at different points on
  // different worker counts. The next request includes the generated ID.
  for (let i = 0; i < 37; i++) {
    const response = await replay({ d }, '', { name: 'read_note', args: {} }).json();
    const id = response.content[0].id;
    ids.add(id);
    const reply = await replay({ d, body: { id } }, 'done').json();
    tokens.add(reply.usage.input_tokens);
  }
  expect(ids.size).toBe(37);
  expect(tokens.size).toBe(1);
  expect(new Set([...ids].map((id) => id.length)).size).toBe(1);
});

test('extra deployments add individual baselines without multiplying identical capability checks', () => {
  const direct = (names) => catalogue(names, []).filter((r) => r.kind === 'direct');
  const first = direct(['A']);
  const names = Array.from({ length: 50 }, (_, i) => 'A' + i);
  const many = direct(['A', ...names]);
  const basic = many.filter((r) => r.task === 'buffered');
  expect(ids(basic)).toEqual(
    ['A', ...names].flatMap((name) => policies.map((mode) =>
      'gateway/responses/' + mode + '/buffered/' + name + '/direct/fixture/' + name + '/create',
    )).sort(),
  );
  expect(ids(many.filter((r) => r.task !== 'buffered'))).toEqual(ids(first.filter((r) => r.task !== 'buffered')));
  expect(ids(direct([...names.reverse(), 'A']))).toEqual(ids(many));
  expect(new Set(direct(['B']).map((r) => r.t.id))).toEqual(new Set(['B']));
  expect(many.length).toBeLessThan((first.length * (names.length + 1)) / 10);
});

test('a distinct capability, policy or provider translation always gets its own example', () => {
  const rows = catalogue(['D', 'B', 'C', 'A', 'E'], [], (input) => {
    const [, b, c, , e] = input.deploymentGroups;
    b.capabilities.push('input.image');
    memberSlice(c, input.deployments[2]).providerDialectId = deploymentOperation(input.deployments[2]).providerDialectId = 'anthropic.messages';
    memberSlice(e, input.deployments[4]).fidelityAdmission.requestModes = ['strict'];
  });
  const selected = (task, mode) => rows.filter((r) =>
    r.kind === 'direct' && r.mode === mode && r.task === task && r.form === 'create',
  ).map((r) => r.t.id).sort();
  expect(selected('image', 'best_effort')).toEqual(['A', 'B', 'C', 'E']);
  expect(selected('image', 'strict')).toEqual(['A', 'B', 'C']);
  expect(selected('pdf', 'best_effort')).toEqual(['A', 'C', 'E']);
});

test('tool choice requirements retain each namespace regression and only split tool scenarios', () => {
  const rows = catalogue(['A', 'B', 'C', 'D'], [], (input) => {
    for (const d of input.deployments.slice(1, 3)) deploymentOperation(d).requiresExplicitToolChoice = true;
    input.deploymentGroups[3].capabilities = ['streaming.lifecycle'];
  }).filter((r) => r.kind === 'direct');
  for (const mode of policies) {
    for (const form of ['create', 'stream']) {
      const selected = (task) => rows.filter((r) => r.task === task && r.mode === mode && r.form === form);
      expect(selected('namespace').map((r) => r.t.id)).toEqual(['A', 'B', 'C', 'D']);
      expect(selected('custom').map((r) => r.t.id)).toEqual(['A', 'B', 'D']);
      expect(selected('image').map((r) => r.t.id)).toEqual(['A']);
    }
  }
});

test.each(['anthropic.messages', 'openai.responses', 'openai.chat-completions'])(
  '%s distinguishes Messages history and tool turns by continuation domain',
  (clientDialectId) => {
    const rows = catalogue(['A', 'B', 'C'], [], (input) => {
      for (const [i, d] of input.deployments.entries()) {
        const g = input.deploymentGroups[i];
        g.clientDialectId = clientDialectId;
        for (const op of [deploymentOperation(d), memberSlice(g, d)]) {
          op.providerDialectId = 'anthropic.messages';
          op.continuationDomainId = i === 1 ? 'other' : 'shared';
        }
      }
    }).filter((r) => r.kind === 'direct' && !r.omitPolicy);
    for (const mode of policies) {
      for (const form of ['create', 'stream']) {
        const selected = (task) => rows.filter((r) => r.mode === mode && r.form === form && r.task === task).map((r) => r.t.id);
        expect(selected('tools')).toEqual(['A', 'B']);
        expect(selected('history')).toEqual(['A', 'B']);
        expect(selected('image')).toEqual(['A']);
      }
    }
  },
);

test('Responses compaction and default controls cover each approved continuation domain', () => {
  const rows = catalogue(['A', 'B', 'C'], [], (input) => {
    for (const [i, d] of input.deployments.entries()) {
      const g = input.deploymentGroups[i];
      for (const op of [deploymentOperation(d), memberSlice(g, d)]) {
        op.continuationDomainId = i === 1 ? 'other' : 'shared';
        op.fidelityAdmission.degradationDecisions = [{
          clientDialectId: g.clientDialectId,
          degradationId: 'drop-foreign-reasoning-replay',
          when: { canonicalPath: '$.input' },
          action: 'omit',
          resultContract: { reportCode: 'state-omitted' },
        }];
      }
    }
  }).filter((r) => r.kind === 'direct' && r.task === 'compact');
  for (const mode of policies)
    for (const form of ['create', 'stream'])
      expect(rows.filter((r) => r.mode === mode && r.form === form && !r.omitPolicy).map((r) => r.t.id)).toEqual(['A', 'B']);
  expect(rows.filter((r) => r.omitPolicy).map((r) => [r.t.id, r.mode, r.form])).toEqual([
    ['A', 'best_effort', 'create'],
    ['B', 'best_effort', 'create'],
  ]);
});

test('control honoring and implicit Responses controls distinguish otherwise identical operations', () => {
  const rows = catalogue(['A', 'B', 'C', 'D'], [], (input) => {
    input.behaviorContractDefinitions.push({ behaviorContractId: 'serial', capabilityId: 'tools.parallel-calls-disabled' });
    input.parameterDomainDefinitions.push(
      { parameterDomainId: 'exact', domain: { values: ['EXACT'] } },
      { parameterDomainId: 'loss', domain: { values: ['LOSS_REQUIRED'] } },
    );
    for (const [i, d] of input.deployments.entries()) {
      const g = input.deploymentGroups[i];
      if (i < 2) g.capabilities.push('tools.parallel-calls-disabled');
      for (const op of [deploymentOperation(d), memberSlice(g, d)]) {
        op.continuationDomainId = i === 3 ? 'other' : 'shared';
        if (i < 2) op.effectiveBehaviorBindings.push({
          behaviorContractId: 'serial',
          parameterBindings: [{ parameterId: 'control.honoring', parameterDomainId: i ? 'loss' : 'exact' }],
        });
      }
    }
  }).filter((r) => r.kind === 'direct' && r.mode === 'strict' && r.form === 'create');
  const selected = (task) => rows.filter((r) => r.task === task).map((r) => r.t.id);
  expect(selected('serial-tools')).toEqual(['A', 'B', 'C', 'D']);
  expect(selected('json-schema')).toEqual(['A', 'D']);
  expect(selected('image')).toEqual(['A']);
});

test('Chat checks signature disclosures on signed Messages replies outside history scenarios', () => {
  const rows = catalogue(['A', 'B', 'C'], [], (input) => {
    for (const [i, d] of input.deployments.entries()) {
      const g = input.deploymentGroups[i];
      g.clientDialectId = 'openai.chat-completions';
      for (const op of [deploymentOperation(d), memberSlice(g, d)]) {
        op.providerDialectId = 'anthropic.messages';
        op.continuationDomainId = i === 1 ? 'other' : 'shared';
      }
    }
  }, () => ({ text: { content: [{ type: 'thinking', signature: 'signed' }] } }));
  expect(rows.filter((r) => r.kind === 'direct' && r.task === 'json-schema' && r.mode === 'best_effort' && r.form === 'create')
    .map((r) => r.t.id)).toEqual(['A', 'B']);
});

test('a shared group cannot lend a capability to a member without the binding', () => {
  const rows = catalogue(['A', 'A2'], [], (input) => {
    deploymentOperation(input.deployments[1]).effectiveBehaviorBindings = [];
  }).filter((r) => r.kind === 'direct' && r.t.id === 'A2');
  expect(rows.filter((r) => r.task === 'tools')).toHaveLength(4);
  expect(rows.some((r) => r.task === 'pdf')).toBe(false);
});

test('recorded reasoning and tool state each select the affected deliveries only', () => {
  const plain = { output: [{ type: 'message' }] };
  const sealed = { output: [{ type: 'reasoning', encrypted_content: 'state' }] };
  const rows = catalogue(['A', 'B', 'C', 'D'], [], undefined, ({ deploymentId: id }) => ({
    text: id === 'B' ? sealed : plain,
    tool: id === 'C' ? sealed : plain,
  })).filter((r) => r.kind === 'direct');
  const selected = (task) => [...new Set(rows.filter((r) => r.task === task).map((r) => r.t.id))];
  expect(selected('buffered')).toEqual(['A', 'B', 'C', 'D']);
  expect(selected('image')).toEqual(['A', 'B']);
  expect(selected('tools')).toEqual(['A', 'B', 'C']);
});

test('signed, redacted and plain thinking replies exercise separate translations', () => {
  const rows = catalogue(['A', 'B', 'C', 'D'], [], undefined, ({ deploymentId: id }) => ({
    text: { content: [id === 'A' ? { type: 'text' } : id === 'B'
      ? { type: 'redacted_thinking', data: 'state' }
      : { type: 'thinking', signature: 'signed' }] },
  }));
  expect(rows.filter((r) => r.task === 'stream' && r.mode === 'strict' && r.kind === 'direct')
    .map((r) => r.t.id)).toEqual(['A', 'B', 'C']);
});

test('extra router members add primary and reachable fallbacks once per ranking', () => {
  const rows = catalogue(['A', 'B', 'C'], ['A', 'B', 'C']).filter((r) => r.t.router && r.mode === 'strict');
  for (const effort of [undefined, 'omitted']) {
    const routes = rows.filter((r) => r.effort === effort && ['primary', 'fallback'].includes(r.kind));
    expect(routes.map((r) => [r.member.deploymentId, r.task, r.failures])).toEqual([
      ['A', 'buffered', 0],
      ['B', 'buffered', 0],
      ['B', 'buffered', 1],
      ['C', 'buffered', 0],
      ['C', 'buffered', 1],
      ['C', 'buffered', 2],
    ]);
  }
  for (const task of ['custom', 'tools', 'history', 'search', 'image', 'pdf', 'file']) {
    const selected = rows.filter((r) => r.task === task);
    for (const form of ['create', 'stream']) {
      const [primary, retry] = selected.filter((r) => r.form === form);
      expect(primary.kind).toBe('pool');
      expect(retry.kind).toBe('pool');
      expect(retry.failures).toBe(1);
      expect(retry.origin).toContain('/' + task + '-fallback/');
      expect(firstStep(retry)).toEqual(firstStep(primary));
    }
  }
});

test('the attempt budget caps retry depth without truncating any ranking', () => {
  const names = ['A', 'B', 'C', 'D', 'E'];
  const all = catalogue(names, names, (input) => {
    input.parameterDomainDefinitions[0].domain.values.push('high');
  }, undefined, false, (id) => ['medium', 'high'].map(effort =>
    ({ effort, intelligenceIndex: { value: 100 - id.charCodeAt(0) } })));
  for (const mode of policies)
    for (const effort of [undefined, 'omitted', 'high']) {
      const paths = all.filter(r => r.mode === mode && r.t.router && r.effort === effort && r.member);
      for (const [i, name] of names.entries()) {
        const expected = [0, 1, 2].filter(n => n <= i);
        const rows = paths.filter(r => r.member.deploymentId === name);
        expect(rows.map(r => r.failures)).toEqual(expected);
        for (const row of rows) {
          const prior = effort === 'omitted' ? names.slice(0, row.failures) : names.slice(i - row.failures, i);
          expect(row.ready.map(d => d.deploymentId)).toEqual([...prior, name]);
          if (effort) expect(row.origin.endsWith('/effort-' + effort + '/via/' + [...prior, name].join('/'))).toBe(true);
        }
      }
    }
});

test('a member measured only outside medium joins omitted and explicit rankings with its own fallbacks', () => {
  const names = ['A', 'B', 'C'];
  const rows = catalogue(names, names, (input) => {
    input.parameterDomainDefinitions[0].domain.values.push('low', 'high');
  }, undefined, false, (id) => {
    const values = { A: { medium: 60, high: 40 }, B: { high: 55 }, C: { low: 95 } };
    return Object.entries(values[id]).map(([effort, value]) => ({ effort, intelligenceIndex: { value } }));
  }).filter((r) => r.t.router && r.task === 'buffered');
  for (const mode of policies) {
    const forMode = rows.filter((r) => r.mode === mode);
    const selected = (effort) => forMode.filter((r) => r.effort === effort);
    const order = (effort) => selected(effort).filter((r) => r.kind === 'primary').map((r) => r.member.deploymentId);
    expect(order()).toEqual(['A']);
    expect(order('high')).toEqual(['B', 'A']);
    expect(order('low')).toEqual(['C']);
    expect(order('omitted')).toEqual(['C', 'A', 'B']);
    expect(firstStep(selected('omitted')[0]).body).not.toHaveProperty('reasoning');
    expect(firstStep(selected('high')[0]).body.reasoning).toEqual({ effort: 'high' });
    expect(selected('omitted').find((r) => r.failures === 2).ready.map((d) => d.deploymentId)).toEqual(['C', 'A', 'B']);
  }
});

test('an effort on a sibling cannot predict a deployment will admit that request', () => {
  const rows = catalogue(['A', 'A2', 'B'], ['A', 'B'], (input) => {
    input.parameterDomainDefinitions[0].domain.values.push('high');
    deploymentOperation(input.deployments[0]).effectiveBehaviorBindings = [];
  }, undefined, false, (id) => [{ effort: 'high', intelligenceIndex: { value: id === 'A' ? 90 : 80 } }]);
  const high = rows.filter((r) => r.mode === 'strict' && r.effort === 'high');
  expect(high.filter((r) => r.kind === 'primary').map((r) => r.member.deploymentId)).toEqual(['A2', 'B']);
  const isolated = rows.find(r => r.mode === 'strict' && r.effort === 'omitted' &&
    r.kind === 'primary' && r.member.deploymentId === 'A');
  expect(isolated.unranked).toBe(true);
  expect(isolated.ordered.map(d => d.deploymentId)).toEqual(['A2', 'B']);
  const path = high.find((r) => r.kind === 'fallback');
  expect(arrangeFallback(path, new Set()).attempts).toEqual(['A2', 'B']);
});

test('omitted effort reaches a disabled-only member only when all ready candidates are disabled-only', () => {
  const names = ['A', 'B', 'B2', 'C', 'C2'];
  const rows = catalogue(names, ['A', 'B', 'C'], (input) => {
    input.parameterDomainDefinitions[0].domain.values.push('none');
    input.parameterDomainDefinitions.push({ parameterDomainId: 'off', domain: { values: ['none'] } });
    for (const member of input.deployments.filter(d => d.deploymentId.endsWith('2')))
      deploymentOperation(member).effectiveBehaviorBindings[0].parameterBindings[0].parameterDomainId = 'off';
  }, undefined, false, (id) => [
    { effort: 'medium', reasoning: true, intelligenceIndex: { value: 100 - id.charCodeAt(0) } },
    { effort: null, reasoning: false, intelligenceIndex: { value: 90 - id.charCodeAt(0) } },
  ]).filter(r => r.t.router && r.mode === 'strict' && r.effort === 'omitted' && r.member);
  const paths = (id) => rows.filter(r => r.member.deploymentId === id).map(r => r.ready.map(d => d.deploymentId));
  expect(paths('B2')).toEqual([['B2']]);
  expect(paths('C2')).toEqual([['C2'], ['B2', 'C2']]);
  expect(paths('C')).toEqual([['C'], ['A', 'C'], ['A', 'B', 'C']]);
});

test('strict Messages without adaptive thinking keeps translated candidates after applying each threshold', () => {
  const variant = (effort, value, usd) => ({ effort, intelligenceIndex: { value }, costPerTask: { usd } });
  const group = {
    groupId: 'sample', publicModelId: 'sample', deploymentIds: ['D'],
    operations: [{ providerDialectId: 'openai.responses', fidelityAdmission: { defaultMode: 'strict' } }],
  };
  const t = {
    api: 'messages', address: 'aa/fixture',
    router: { modelGroupStrategy: { strategy: { pipeline: [
      { filter: { intelligence: { '>=': 40 } } }, { sort: [{ 'cost-per-task': 'asc' }] },
    ] } } },
    pool: [{
      group, efforts: ['medium', 'high', 'max'], members: [{ deploymentId: 'D', operations: [{ providerDialectId: 'openai.responses' }] }],
      variants: [variant('medium', 35, 1), variant('high', 50, 2), variant('max', 60, 3)],
    }],
  };
  expect(ranking(t, 'strict', 'high').eligible).toEqual([]);
  expect(ranking(t, 'strict', 'omitted').eligible).toMatchObject([{ name: 'sample', effort: 'high', score: 2 }]);
  const { body } = firstStep({ t, mode: 'strict', task: 'buffered', form: 'create', effort: 'omitted' });
  expect(body).not.toHaveProperty('thinking');
  expect(body).not.toHaveProperty('output_config');
});

test('approval changes separate the affected best effort request and leave strict alone', () => {
  const rows = catalogue(['A', 'B'], [], (input) => {
    deploymentOperation(input.deployments[1]).fidelityAdmission.degradationDecisions.push({
      clientDialectId: 'openai.responses',
      when: { canonicalPath: '$.tools' },
      action: 'approximate',
      resultContract: { reportCode: 'fixture.custom' },
    });
  });
  const selected = rows.filter((r) => r.t.id === 'B' && r.task === 'custom');
  expect(selected.map((r) => [r.mode, r.form])).toEqual([['best_effort', 'create'], ['best_effort', 'stream']]);
  expect(rows.some((r) => r.t.id === 'B' && r.task === 'pdf')).toBe(false);
});

test('identical deployments add distinct direct cases in every SDK and survive router edits', () => {
  expect(languages).toEqual(['typescript', 'python', 'rust']);
  const before = catalogue(['A', 'B'], ['A', 'B']);
  const added = catalogue(['A', 'A2', 'B'], ['A', 'B']);
  const moved = catalogue(['A', 'A2', 'B'], ['B']);
  const removed = catalogue(['A', 'B'], ['B']);
  const direct = (rows, target) => ids(rows.filter((r) => r.kind === 'direct' && r.t.id === target));
  const plain = (rows) => rows.filter((r) => !(r.kind === 'pool' && r.retry) && !r.effort && r.mode === 'strict' && r.task === 'buffered' && r.t.router);
  const routes = (rows) => plain(rows).map((r) => [r.kind, r.ready.map((d) => d.deploymentId).join(',')]);
  const original = direct(before, 'A');
  expect(original.length).toBeGreaterThan(0);
  expect(direct(added, 'A2')).toEqual(
    policies.map((mode) => 'gateway/responses/' + mode + '/buffered/A2/direct/fixture/A2/create').sort(),
  );
  for (const selection of [added, moved, removed]) {
    expect(direct(selection, 'A')).toEqual(original);
    expect(direct(selection, 'B')).toEqual(direct(before, 'B'));
    expect(new Set(ids(selection)).size).toBe(selection.length);
  }
  expect(direct(moved, 'A2')).toEqual(direct(added, 'A2'));
  expect(direct(removed, 'A2')).toEqual([]);
  expect(routes(added)).toEqual([
    ['pool', 'A,A2,B'],
    ['primary', 'A'],
    ['primary', 'A2'],
    ['fallback', 'A,A2'],
    ['primary', 'B'],
    ['fallback', 'A2,B'],
    ['fallback', 'A,A2,B'],
  ]);
  expect(routes(moved)).toEqual([
    ['pool', 'B'],
    ['primary', 'B'],
  ]);
  expect(routes(removed)).toEqual(routes(moved));
  expect(routes(catalogue(['A', 'B'], []))).toEqual([['pool', '']]);
  expect(plain(catalogue(['A', 'B'], []))[0].id).toContain('/strict/buffered/aa/fixture/pool/');
  const extra = added.filter((r) => r.kind === 'direct' && r.t.id === 'A2');
  const results = Object.fromEntries(
    ['gateway', ...languages].map((l) => [l, extra.map((r) =>
      l === 'gateway' ? { ...refused(r.id)[0], origin: r.origin } : refused(r.id)[1],
    )]),
  );
  const checks = reconcile(extra, results);
  for (const language of languages)
    expect(
      ids(checks.filter((c) => c.results.some((s) => s.language === language && !s.issues.length)).map((c) => c.row)),
    ).toEqual(direct(added, 'A2'));
});

test('routing observes both attempt ceilings and preserves refusals before fallback', () => {
  const rows = catalogue(['A', 'A2', 'A3', 'B'], ['A', 'B']).filter(
    (r) => !r.effort && r.task === 'buffered' && r.mode === 'best_effort' && r.kind === 'fallback',
  );
  expect(rows.every((r) => r.failures < 3)).toBe(true);
  expect(rows.filter((r) => r.member.deploymentId === 'A3').map((r) => r.failures)).toEqual([1]);
  const last = rows.find((r) => r.member.deploymentId === 'B' && r.failures === 2);
  expect(arrangeFallback(last, new Set(['A', 'A3', 'B'])).attempts).toEqual(['A', 'A3', 'B']);
  const short = arrangeFallback(last, new Set(['A', 'B']));
  expect(short.unavailable).toBe(true);
  expect(short.attempts).toEqual(['A', 'B']);
  expect(short.id).toBe(last.id);
});

function refused(id = 'tool') {
  const shared = { id, requests: [] };
  return [
    {
      ...shared,
      steps: [{ fidelity: 'strict' }],
      upstream: [],
      generatedClocks: [],
      turns: [
        {
          ok: false,
          status: 422,
          attempts: [],
          policies: [],
          error: { code: 'unsupported', message: 'tools[0] of type "custom"' },
        },
      ],
    },
    {
      ...shared,
      turns: [
        {
          ok: false,
          served: [],
          decisions: [],
          projections: [],
          count: 0,
          error: { kind: 'UnsupportedRequest', path: '$.tools[0]', message: 'custom' },
        },
      ],
    },
  ];
}

test('missing hosted replies stay visible without granting the SDK another target’s evidence', () => {
  const rows = catalogue(['A', 'B'], ['A', 'B'], (input) => {
    for (const g of input.deploymentGroups) g.capabilities.push('tools.web-search');
  }).filter((r) => r.mode === 'best_effort' && r.task === 'search-execution');
  expect(rows.map((r) => [r.t.id, r.retry])).toEqual([
    ['A', false], ['B', false], ['aa/fixture', false], ['aa/fixture', true],
  ]);
  const [a, b, primary, fallback] = rows;
  for (const r of rows) expect(checks(r).map((c) => c.task)).toEqual(['search-execution', 'search-answer', 'search-citation']);
  const coverage = searchCoverage();
  const observe = (row, proof, attempts) => coverage.observe(row, {
    searchProof: { [row.id]: proof },
    turns: [{ attempts, ok: proof !== 'request only', status: proof === 'request only' ? 400 : 200 }],
  });
  expect(() => observe(a, undefined, ['A'])).toThrow('Missing hosted search proof');
  coverage.observe(b, { turns: [{ status: 422, ok: false, attempts: [] }] });
  observe(a, 'captured', ['A']);
  observe(b, 'controlled', ['B']);
  observe(primary, 'captured', ['A']);
  for (const entry of checks(fallback)) observe(entry, 'request only', ['A', 'B']);
  observe(checks(primary)[2], 'provider limitation', ['A']);
  expect(coverage.counts).toEqual({ captured: 2, controlled: 1, 'request only': 3, 'provider limitation': 1 });
  expect([...coverage.bindings.keys()]).toEqual(['responses/B', 'responses/aa/fixture']);
  expect([...coverage.bindings.get('responses/aa/fixture').paths]).toEqual([
    'best_effort · fallback · B · request only',
    'best_effort · primary · A · provider limitation · search-citation',
  ]);
  const pairs = focusedCase(rows, checks(fallback)[2].id);
  expect(pairs.retry).toBe(true);
  expect(pairs.task).toBe('search-citation');
});

test.each(['messages', 'responses'])('the %s search handle must survive as a protected ID', (api) => {
  const call = { type: 'server_tool_use', name: 'web_search', id: 'provider-id' };
  const raw = { content: [call] };
  const project = (id) => api === 'messages'
    ? { content: [{ ...call, id }] }
    : { output: [{ type: 'web_search_call', id }] };
  for (const id of ['provider-id', 'random-id', 'srvtoolu_tokedex_v1_'])
    expect(searchHandleMismatch(raw, project(id))).toBe('missing protected search handle');
  expect(searchHandleMismatch(raw, project('srvtoolu_tokedex_v1_example'))).toBeUndefined();
});

test.each(['messages', 'chat', 'responses'])('a %s search route sends JSON to in-process and wire clients', (api) => {
  const row = catalogue(['A'], ['A'], (input) => input.deploymentGroups[0].capabilities.push('tools.web-search'))
    .find((r) => r.t.router && r.task === 'search-execution');
  const { body } = firstStep({ ...row, t: { ...row.t, api } });
  expect(body).toStrictEqual(JSON.parse(JSON.stringify(body)));
  expect(body.reasoning ?? body.thinking ?? body.output_config ?? body.reasoning_effort).toBeDefined();
});

test('one search reports independent execution, answer and citation checks and requires evidence for all three', () => {
  const rows = catalogue(['A'], [], (input) => input.deploymentGroups[0].capabilities.push('tools.web-search'), undefined, true)
    .filter((r) => r.mode === 'strict' && r.task.startsWith('search-'));
  expect(rows.map((r) => r.task)).toEqual(['search-none', 'search-execution']);
  const row = rows[1];
  expect(row.selection).toBe('Controlled search translation');
  const entries = checks(row);
  expect(entries.map((r) => r.task)).toEqual(['search-execution', 'search-answer', 'search-citation']);
  const [ref, sdk] = refused(row.id);
  ref.origin = row.origin;
  const all = { gateway: [ref], ...Object.fromEntries(languages.map((l) => [l, [sdk]])) };
  ref.checks = { [row.id]: null, [entries[1].id]: null };
  expect(() => reconcile([row], all)).toThrow('wrong shared checks');
  ref.checks[entries[2].id] = 'missing citation';
  const outcomes = () => reconcile([row], all).map((c) => c.results.map((s) => s.issues.length));
  expect(outcomes()).toEqual([[0, 0, 0], [0, 0, 0], [1, 1, 1]]);
  ref.checks[entries[2].id] = null;
  all.rust = [{ ...sdk, requests: [{ model: 'unexpected' }] }];
  expect(outcomes()).toEqual([[0, 0, 1], [0, 0, 1], [0, 0, 1]]);
});

test.each(languages)('rejects an absent, partial, duplicate or extra %s result', (language) => {
  const [ref, sdk] = refused();
  const all = { gateway: [ref], ...Object.fromEntries(languages.map((l) => [l, [sdk]])) };
  expect(reconcile([ref], all)[0].results.every((r) => !r.issues.length)).toBe(true);
  for (const data of [undefined, [], [sdk, sdk], [sdk, { ...sdk, id: 'stale' }]]) {
    expect(() => reconcile([ref], { ...all, [language]: data })).toThrow(language);
  }
  expect(() => reconcile([ref, ref], all)).toThrow('duplicate expected');
});

test('a precise reference refusal needs an unavailable capability on every ready ranked member', () => {
  let input;
  catalogue(['A', 'B'], ['A', 'B'], (data) => {
    input = data;
    data.behaviorContractDefinitions.push({ behaviorContractId: 'stream', capabilityId: 'streaming.lifecycle' });
    const streaming = { behaviorContractId: 'stream', parameterBindings: [] };
    for (const group of data.deploymentGroups)
      memberSlice(group, data.deployments.find((d) => d.deploymentId === group.deploymentIds[0])).effectiveBehaviorBindings.push(streaming);
    deploymentOperation(data.deployments[1]).effectiveBehaviorBindings.push(streaming);
  });
  const prove = refusalProof(input);
  const issue = { code: 'unsupported', message: 'streaming is not supported by this model' };
  const direct = { api: 'responses', groups: [input.deploymentGroups[0]], ready: ['A'] };
  const router = { ...direct, groups: input.deploymentGroups, ready: ['A', 'B'], ranked: ['A', 'B'] };
  const check = (target, body = { stream: true }, error = issue) => prove(target, 'stream', error, body, 'strict');
  expect(check(direct)).toBe('streaming');
  expect(() => check(direct, { stream: false })).toThrow('catalogue limitation');
  expect(() => check(direct, undefined, { ...issue, message: 'unsupported $.input' })).toThrow('unsupported request field');
  expect(() => check(router)).toThrow('catalogue limitation');
  expect(check({ ...router, ready: ['A'] })).toBe('streaming');
  expect(check({ ...router, ranked: ['A'] })).toBe('streaming');
});

test('a Messages schema refusal must identify the same caller field in each SDK', () => {
  const [g, a] = refused();
  g.turns[0].error.message = '$.output_config.format.schema: Choose a provider that enforces JSON schemas.';
  const error = { kind: 'UnsupportedRequest', message: g.turns[0].error.message };
  a.turns[0].error = error;
  expect(compare(g, a)).toEqual([]);
  error.message = '$.text.format.schema: Choose a provider that enforces JSON schemas.';
  expect(compare(g, a)).toContain('turn 1 missing Messages schema refusal');
});

test.each([
  ['foreign', 'this model cannot replay reasoning state from another provider or model. Remove the foreign thinking blocks',
    ['foreign signed reasoning item', 'reasoning state from another provider or model', 'thinking from another model']],
  ['unsigned', 'this model requires a signature on thinking blocks. Remove unsigned thinking or allow best_effort', ['unsigned thinking']],
])('a refusal of %s thinking must name that thinking in each SDK', (kind, remedy, features) => {
  const [g, a] = refused();
  g.turns[0].error.message = 'request cannot be represented by this deployment without losing required state: $.input; ' + remedy;
  for (const feature of features) {
    a.turns[0].error = { kind: 'FidelityError', phase: 'request', issues: [{ path: '$.input', feature }] };
    expect(compare(g, a)).toEqual([]);
  }
  a.turns[0].error.issues[0].feature = 'encrypted compaction';
  expect(compare(g, a)).toContain('turn 1 missing ' + kind + ' thinking refusal');
});

test('strict refusal must identify the unsupported tool without dispatch', () => {
  const [g, a] = refused();
  expect(compare(g, a)).toEqual([]);
  a.turns[0].error = { kind: 'UnsupportedRequest', path: '$.tools[1]', message: 'image' };
  expect(compare(g, a)).toContain('turn 1 wrong tool');
  a.turns[0].error.message = 'custom';
  expect(compare(g, a)).toContain('turn 1 wrong tool');
  a.turns[0].error = { kind: 'UnsupportedRequest', message: 'image' };
  expect(compare(g, a)).toContain('turn 1 missing custom refusal');
  a.requests = [{ model: 'forbidden' }];
  expect(compare(g, a)).toContain('provider.0');
});

test('strict Chat result refusal must identify the reasoning echo and stop after the first dispatch', () => {
  const [g, a] = refused();
  const result = { tool_calls: [{ id: 'call' }], reasoning_content: 'thought' };
  const report = { policy: 'strict', fidelity: 'native', degradations: [] };
  g.upstream = [{ json: result }];
  g.steps.unshift({ fidelity: 'strict' });
  g.turns.unshift({
    ok: true, attempts: ['first'], served: 'first', policies: ['strict'], applied: 'strict',
    codes: [], terminal: [], result,
  });
  a.turns.unshift({ ok: true, count: 1, decisions: [report], projections: [], served: ['first'], result });
  g.turns[1].error.message = 'request cannot be represented by this deployment without losing required state: $.messages';
  const issue = {
    path: '$.messages', code: 'provider.degradation.chat.reasoning_echo_omitted', feature: 'unsigned assistant reasoning echo',
  };
  const error = { kind: 'FidelityError', phase: 'request', issues: [issue] };
  const follow = a.turns[1];
  Object.assign(follow, { count: 1, error });
  expect(compare(g, a)).toEqual([]);
  for (const change of [
    { phase: 'response' }, { kind: 'UnsupportedRequest' }, { issues: [{ ...issue, path: '$.input' }] },
    { issues: [{ ...issue, code: 'other' }] }, { issues: [{ ...issue, feature: 'other' }] },
  ]) {
    follow.error = { ...error, ...change };
    expect(compare(g, a)).toEqual([
      change.phase ? 'turn 2 expected unsupported request' : 'turn 2 missing Chat reasoning echo refusal',
    ]);
  }
  follow.error = error;
  follow.count++;
  expect(compare(g, a)).toContain('turn 2 attempts');
  follow.count--;
  a.turns[0].served = ['other'];
  expect(compare(g, a)).toContain('turn 1 serving deployment');
});

test('a buffered answer calls the observer once for a loss or a note, and never for neither', () => {
  const native = { policy: 'strict', fidelity: 'native', degradations: [] };
  const loss = { ...native, fidelity: 'degraded', degradations: [{ code: 'provider.degradation.answer.usage_unknown' }] };
  const note = { ...native, issues: [{ code: 'provider.answer.unknown_members' }] };
  const run = (report, projections) => {
    const codes = (report ?? native).degradations.map(({ code }) => code);
    const turn = { ok: true, attempts: ['fixture'], served: 'fixture', policies: ['strict'], applied: 'strict', codes, terminal: codes, report, result: {} };
    return compare(
      { id: 'answer', upstream: [], generatedClocks: [], requests: [], steps: [{ fidelity: 'strict' }], turns: [turn] },
      { id: 'answer', requests: [], turns: [{ ok: true, count: 1, decisions: [native], projections, served: ['fixture'], result: {} }] },
    );
  };
  for (const report of [loss, note]) {
    expect(run(report, [report])).toEqual([]);
    expect(run(report, [])).toEqual(['turn 1 response omission callback']);
    expect(run(report, [report, report])).toEqual(['turn 1 response omission callback']);
    expect(run(report, [native])).not.toEqual([]);
  }
  expect(run(undefined, [])).toEqual([]);
  expect(run(undefined, [note])).toEqual(['turn 1 response omission callback']);
});

test('mismatched requests, undisclosed approximations and wrong usage all fail parity', () => {
  const report = {
    policy: 'best_effort',
    fidelity: 'degraded',
    providerProfileId: 'profile',
    degradations: [{ code: 'fixture.custom' }],
  };
  const requests = [{ tools: [{ name: 'patch' }] }];
  const result = { usage: { total_tokens: 41 } };
  const g = {
    id: 'custom',
    upstream: [],
    generatedClocks: [],
    requests,
    steps: [{}],
    turns: [
      {
        attempts: ['fixture'],
        policies: [report.policy],
        ok: true,
        report,
        applied: report.policy,
        codes: ['fixture.custom'],
        terminal: ['fixture.custom'],
        served: 'fixture',
        result,
      },
    ],
  };
  const a = structuredClone({
    id: g.id,
    requests,
    turns: [{ count: 1, ok: true, decisions: [report], projections: [], served: ['fixture'], result }],
  });
  expect(compare(g, a)).toEqual([]);
  const altered = structuredClone(a);
  altered.turns[0].decisions[0].policy = 'strict';
  expect(compare(g, altered)).toContain('turn 1 attempt policies');
  a.requests[0].tools[0].name = 'ignored';
  a.turns[0].decisions[0].degradations = [];
  a.turns[0].result.usage.total_tokens = 42;
  expect(compare(g, a)).toEqual([
    'provider.0.tools.0.name',
    'turn 1 decision.degradations.0',
    'turn 1 reply.usage.total_tokens',
  ]);
});

test('focused evidence names only the selected language and can never pass as full coverage', ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'parity-focused-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, 'results');
  mkdirSync(out);
  expect(() => verifier(root, { exclusions: [] }, out, undefined, ['python'])).toThrow('every SDK');
  const row = catalogue(['A'], []).find((r) => r.omitPolicy);
  const verify = verifier(root, { exclusions: [] }, out, row.id, ['python']);
  const [reference, actual] = refused(row.id);
  reference.origin = row.origin;
  writeFileSync(join(root, '0.jsonl'), JSON.stringify(reference) + '\n');
  writeFileSync(join(root, '0.python.jsonl'), JSON.stringify(actual) + '\n');
  verify.batch(0, [row]);
  verify.finish();
  const receipt = JSON.parse(readFileSync(join(out, 'summary.json')));
  expect(receipt).toMatchObject({ status: 'Focused check passed', expected: 1, reconciled: 1, filter: row.id });
  expect(Object.keys(receipt.totals)).toEqual(['python']);
  expect(JSON.parse(readFileSync(join(out, 'results.jsonl')))).toMatchObject({ sdkPolicy: 'omitted', mode: 'best_effort' });
  expect(readFileSync(join(out, 'index.md'), 'utf8')).not.toContain('TypeScript');
});

test('the report keeps both delivery forms and every fallback under the matching gateway link', ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), 'parity-pages-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, 'results');
  mkdirSync(out);
  const verify = verifier(root, { exclusions: [] }, out);
  const rows = catalogue(['A', 'B', 'C'], ['A', 'B', 'C']).filter(
    (r) => r.t.router && r.mode === 'strict' && ['buffered', 'custom'].includes(r.task),
  );
  expect(rows.filter((r) => r.kind === 'fallback').map((r) => r.failures)).toEqual([1, 1, 2, 1, 1, 2]);
  expect(rows.filter((r) => r.task === 'custom').map((r) => r.form)).toEqual(['create', 'stream', 'create', 'stream']);
  for (const [index, row] of rows.entries()) {
    const [reference, actual] = refused(row.id);
    reference.origin = row.origin;
    if (row.also) reference.checks = Object.fromEntries(checks(row).map((r) => [r.id, null]));
    writeFileSync(join(root, index + '.jsonl'), JSON.stringify(reference) + '\n');
    for (const l of languages) writeFileSync(join(root, index + '.' + l + '.jsonl'), JSON.stringify(actual) + '\n');
    verify.batch(index, [row]);
  }
  verify.finish();
  const receipt = JSON.parse(readFileSync(join(out, 'summary.json')));
  expect(new Date(receipt.verifiedAt).toISOString()).toBe(receipt.verifiedAt);
  const report = readFileSync(join(out, 'index.md'), 'utf8');
  expect(report).toContain(receipt.verifiedAt);
  expect(report).toContain(receipt.run);
  expect(receipt).toMatchObject({ executions: 19, expected: 21, reconciled: 21 });
  expect(receipt.selections).toEqual({ 'Routing path': 12, 'Router pool': 9 });
  expect(report).toContain('| Routing path | 12 |');
  const evidence = readFileSync(join(out, 'results.jsonl'), 'utf8').trim().split('\n').map((s) => JSON.parse(s));
  expect(evidence.map((r) => [r.id, r.selection, r.execution])).toEqual(
    rows.flatMap((row) => checks(row).map((r) => [r.id, r.selection, row.id])),
  );
  const links = JSON.parse(readFileSync(join(out, 'links.json'), 'utf8'));
  for (const row of evidence) {
    const [page, anchor] = links[row.origin].split('#');
    const section = readFileSync(join(out, page), 'utf8')
      .split('id="' + anchor + '"')[1]
      .split('\n## ')[0];
    const source = row.id === row.execution ? 'Own' : row.execution;
    expect(section).toContain('| ' + row.id + ' | ' + source + ' | ' + row.selection + ' |');
  }
});

test('a failed driver invalidates a complete set of matching SDK observations', ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'parity-interruption-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, 'results');
  mkdirSync(out);
  const verify = verifier(root, { exclusions: [] }, out);
  const row = catalogue(['A', 'B'], ['A', 'B']).find((r) => r.mode === 'strict' && r.task === 'custom');
  const [reference, actual] = refused(row.id);
  reference.origin = row.origin;
  writeFileSync(join(root, '0.jsonl'), JSON.stringify(reference) + '\n');
  for (const l of languages) writeFileSync(join(root, '0.' + l + '.jsonl'), JSON.stringify(actual) + '\n');
  verify.batch(0, [row]);
  expect(() => verify.finish(false)).toThrow('parity drivers failed');
  expect(JSON.parse(readFileSync(join(out, 'summary.json')))).toMatchObject({
    expected: 1,
    reconciled: 1,
    status: 'Failed',
  });
});
