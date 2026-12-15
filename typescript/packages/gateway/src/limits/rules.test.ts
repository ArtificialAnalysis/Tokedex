// The pure rules under the gate: which budgets bind a key, and how rate
// buckets take and refill.

import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { applicableBudgets, chargedScopes, modelBudgets } from './budget-resolution.js';
import { amountsDisclosed, windowEndMs } from './gate.js';
import { hostedToolsEveryCall, requestEstimate, requestedHostedTools, requestedMaxOutputTokens } from './port.js';
import { createRateLimiter } from './rate-limiter.js';
import { DEFAULT_LIMITS_SETTINGS, EMPTY_LIMITS, scopeIndexKey, type DefaultBudgetRule, type ExplicitBudgetRule, type LimitsSnapshot } from './snapshot.js';

function explicit(id: string, kind: ExplicitBudgetRule['scopeKind'], scopeId: string, window: ExplicitBudgetRule['window'] = 'month', overridesDefaults = true): ExplicitBudgetRule {
  return { budgetId: id, scopeKind: kind, scopeId, window, limitNanoUsd: 1, baselineNanoUsd: 0, unknownPrice: 'block', overridesDefaults };
}

function defaults(id: string, rest: Partial<DefaultBudgetRule> = {}): DefaultBudgetRule {
  return { budgetId: id, withinWorkspaceId: null, window: 'month', limitNanoUsd: 1, unknownPrice: 'allow', overridesDefaults: true, ...rest };
}

function snapshot(rules: readonly ExplicitBudgetRule[], defaultRules: readonly DefaultBudgetRule[] = [], playground: readonly string[] = []): LimitsSnapshot {
  const map = new Map<string, ExplicitBudgetRule[]>();
  for (const rule of rules) map.set(scopeIndexKey(rule.scopeKind, rule.scopeId), [...(map.get(scopeIndexKey(rule.scopeKind, rule.scopeId)) ?? []), rule]);
  return { ...EMPTY_LIMITS, explicit: map, defaults: defaultRules, playgroundKeys: new Map(playground.map((keyId) => [keyId, 'playground:user:usr_A'])), playgroundBudgetNanoUsd: 5 };
}

const SUBJECT = { keyId: 'K', userId: 'usr_A', workspaceId: 'ws_W' };

describe('which budgets bind a key', () => {


  it('stacks every default that reaches a member, in either order, never only the first one stored', () => {
    const everyone = defaults('everyone', { window: 'day', limitNanoUsd: 100 });
    const delegate = defaults('in-W', { window: 'day', limitNanoUsd: 2, withinWorkspaceId: 'ws_W', overridesDefaults: false });
    for (const rules of [[everyone, delegate], [delegate, everyone]]) {
      const bound = applicableBudgets(snapshot([], rules), SUBJECT).filter((budget) => budget.scope.id === 'K');
      assert.deepEqual(bound.map((budget) => budget.budgetId).sort(), ['everyone', 'in-W']);
    }
  });

  it('lets only an override the org wrote take a default off a member; a capped delegate\'s budget binds beside it', () => {
    const blocking = defaults('each-key-day', { window: 'day', unknownPrice: 'block' });
    const delegates = snapshot([explicit('delegate', 'key', 'K', 'day', false)], [blocking]);
    assert.deepEqual(applicableBudgets(delegates, SUBJECT).map((budget) => [budget.budgetId, budget.scope.id]), [['delegate', 'K'], ['each-key-day', 'K']]);
    const orgs = snapshot([explicit('org-set', 'key', 'K', 'day', true)], [blocking]);
    assert.deepEqual(applicableBudgets(orgs, SUBJECT).map((budget) => [budget.budgetId, budget.scope.id]), [['org-set', 'K']]);
    // A container's per-key default replaces the global one only when the org wrote it.
    const global = defaults('each-key');
    for (const [overridesDefaults, expected] of [[true, ['in-W']], [false, ['each-key', 'in-W']]] as const) {
      const limits = snapshot([], [global, defaults('in-W', { withinWorkspaceId: 'ws_W', overridesDefaults })]);
      assert.deepEqual(applicableBudgets(limits, SUBJECT).map((budget) => budget.budgetId), expected);
    }
  });

  it('holds a playground key to its creator\'s daily playground allowance on top of the rest, and charges that pool', () => {
    const limits = snapshot([explicit('b1', 'key', 'K')], [], ['K']);
    assert.deepEqual(applicableBudgets(limits, SUBJECT).map((budget) => [budget.budgetId, budget.scope.id, budget.window, budget.limitNanoUsd]), [['b1', 'K', 'month', 1], ['playground', 'playground:user:usr_A', 'day', 5]]);
    assert.deepEqual(chargedScopes(limits, SUBJECT).at(-1), { kind: 'key', id: 'playground:user:usr_A' });
    assert.deepEqual(applicableBudgets(EMPTY_LIMITS, SUBJECT), []);
    assert.deepEqual(chargedScopes(EMPTY_LIMITS, SUBJECT).map((scope) => scope.kind), ['key', 'member', 'user', 'workspace', 'org'], 'any other key is charged its chain alone');
  });
});

describe('which budgets bind a request for one model', () => {
  it('adds that model\'s budgets in the key\'s workspace and across the organisation, and charges both scopes', () => {
    const limits = snapshot([
      explicit('b1', 'model', 'ws_W:acme/lark-2'), explicit('b2', 'model', 'org_default:acme/lark-2', 'day'),
      explicit('b3', 'model', 'ws_Z:acme/lark-2'), explicit('b4', 'model', 'ws_W:acme/wren-1'), explicit('b5', 'workspace', 'ws_W'),
    ]);
    const lark = modelBudgets(limits, SUBJECT, 'acme/lark-2');
    assert.deepEqual(lark.budgets.map((budget) => [budget.budgetId, budget.scope.id, budget.appliesVia]), [['b1', 'ws_W:acme/lark-2', 'explicit'], ['b2', 'org_default:acme/lark-2', 'explicit']]);
    assert.deepEqual(lark.scopes, [{ kind: 'model', id: 'ws_W:acme/lark-2' }, { kind: 'model', id: 'org_default:acme/lark-2' }]);
    assert.deepEqual(applicableBudgets(limits, SUBJECT).map((budget) => budget.budgetId), ['b5'], 'a key\'s own budgets name no model');
    assert.deepEqual(modelBudgets(limits, SUBJECT, 'acme/finch').budgets, [], 'a model with no budget adds none');
  });
});

describe('what a key holder is shown', () => {
  it('amounts for the key\'s own budget and its holder\'s, never another person\'s, a container\'s or the org\'s', () => {
    const shown = (kind: 'key' | 'member' | 'user' | 'workspace' | 'org', id: string) => amountsDisclosed({ kind, id }, SUBJECT, DEFAULT_LIMITS_SETTINGS);
    assert.deepEqual(
      [shown('key', 'K'), shown('key', 'K2'), shown('member', 'ws_W:usr_A'), shown('member', 'ws_W:usr_B'), shown('user', 'usr_A'), shown('user', 'usr_B'), shown('workspace', 'ws_W'), shown('org', 'org_default')],
      [true, false, true, false, true, false, false, false],
    );
    assert.equal(amountsDisclosed({ kind: 'key', id: 'K' }, SUBJECT, { ...DEFAULT_LIMITS_SETTINGS, amountDisclosure: 'none' }), false);
    // A model's spend is everyone's who calls it, never the caller's own.
    assert.equal(amountsDisclosed({ kind: 'model', id: 'ws_W:acme/lark-2' }, SUBJECT, DEFAULT_LIMITS_SETTINGS), false);
  });
});

describe('budget windows', () => {
  const at = Date.UTC(2026, 8, 30, 23, 59, 59, 999); // Wednesday 30 September 2026

  it('resets at the next boundary, and never for total', () => {
    assert.equal(windowEndMs('day', at), Date.UTC(2026, 9, 1));
    assert.equal(windowEndMs('week', at), Date.UTC(2026, 9, 5));
    assert.equal(windowEndMs('month', at), Date.UTC(2026, 9, 1));
    assert.equal(windowEndMs('month', Date.UTC(2026, 11, 31)), Date.UTC(2027, 0, 1));
    assert.equal(windowEndMs('total', at), null);
  });
});

describe('what a request asks of its upstream', () => {
  it('prices the largest output limit a request names, whichever field its decoder prefers', () => {
    assert.equal(requestedMaxOutputTokens({ max_tokens: 1, max_completion_tokens: 128_000 }), 128_000);
    assert.equal(requestedMaxOutputTokens({ max_completion_tokens: 3, max_tokens: 9 }), 9);
    assert.equal(requestedMaxOutputTokens({ generationConfig: { maxOutputTokens: 7 } }), 7);
    assert.equal(requestedMaxOutputTokens({ max_tokens: '100', max_output_tokens: 0 }), undefined);
  });

  it('names every hosted tool a request lets the model call, in any dialect', () => {
    assert.deepEqual(requestedHostedTools({ tools: [{ type: 'web_search_preview' }, { type: 'function', name: 'f' }, { type: 'file_search', vector_store_ids: [] }] }), ['web_search', 'file_search']);
    assert.deepEqual(requestedHostedTools({ tools: [{ type: 'web_search_20250305', name: 'web_search' }, { type: 'code_execution_20250825', name: 'code_execution' }] }), ['web_search', 'code_interpreter']);
    assert.deepEqual(requestedHostedTools({ tools: [{ type: 'code_interpreter', container: { type: 'auto' } }, { type: 'image_generation' }] }), ['code_interpreter', 'image_generation']);
    assert.deepEqual(requestedHostedTools({ web_search_options: {} }), ['web_search']);
    assert.deepEqual(requestedHostedTools({ tools: [{ googleSearch: {} }] }), ['web_search']);
    assert.deepEqual(requestedHostedTools({ tools: [{ googleMaps: {} }] }), ['web_search'], 'Gemini bills a Maps grounding query as a search query');
    assert.deepEqual(requestedHostedTools({ tools: [{ codeExecution: {} }, { urlContext: {} }] }), [], 'Gemini bills code execution and URL context as tokens');
    assert.deepEqual(requestedHostedTools({ tools: [{ type: 'function', function: { name: 'web_search' } }], web_search_options: null }), []);
    assert.deepEqual(requestedHostedTools(null), []);
    assert.deepEqual([hostedToolsEveryCall({ web_search_options: {} }), hostedToolsEveryCall({ tools: [{ type: 'web_search' }] })], [['web_search'], []], 'only a search model searches on every call');
  });

  it('reserves Chat web search at admission without treating availability as a billed call', () => {
    assert.deepEqual(requestEstimate({ estimateInputTokens: () => 5 }, { web_search_options: {} }, 100), {
      inputTokens: 5, hostedTools: ['web_search'],
    });
  });

});

describe('rate buckets', () => {
  const key = { scope: { kind: 'key' as const, id: 'K' }, perMinute: 60 };
  const user = { scope: { kind: 'user' as const, id: 'U' }, perMinute: 2 };

  it('take from every bucket or none, and refill at their rate', () => {
    const limiter = createRateLimiter();
    assert.equal(limiter.take([key, user], 0).allowed, true);
    assert.equal(limiter.take([key, user], 0).allowed, true);
    const refused = limiter.take([key, user], 0);
    assert.deepEqual([refused.allowed, refused.retryAfterMs, refused.tightest?.scope.kind], [false, 30_000, 'user']);
    // The key's bucket lost nothing to the refusal.
    assert.equal(limiter.peek([key], 0)[0]?.remaining, 58);
    assert.equal(limiter.take([key, user], 30_000).allowed, true);
  });

  it('allow a burst above the per-minute rate when one is set, and ignore rules that limit nothing', () => {
    const limiter = createRateLimiter();
    const bursty = { scope: { kind: 'key' as const, id: 'B' }, perMinute: 1, burst: 3 };
    for (let request = 0; request < 3; request += 1) assert.equal(limiter.take([bursty], 0).allowed, true);
    assert.equal(limiter.take([bursty], 0).allowed, false);
    assert.equal(limiter.take([{ scope: { kind: 'key', id: 'Z' }, perMinute: 0 }], 0).allowed, true);
  });

  it('name the bucket with the longest wait when several refuse, and give back a refunded token once', () => {
    const limiter = createRateLimiter();
    const fast = { scope: { kind: 'key' as const, id: 'K' }, perMinute: 60, burst: 1 };
    const slow = { scope: { kind: 'key' as const, id: 'K' }, perMinute: 2, burst: 1 };
    assert.equal(limiter.take([fast, slow], 0).allowed, true);
    const refused = limiter.take([fast, slow], 0);
    assert.deepEqual([refused.allowed, refused.retryAfterMs, refused.tightest?.limit], [false, 30_000, 2]);
    limiter.refund([fast, slow, slow], 0);
    assert.deepEqual(limiter.peek([fast, slow], 0).map((bucket) => bucket.remaining), [1, 1], 'each bucket once, never past its capacity');
    assert.equal(limiter.take([fast, slow], 0).allowed, true);
  });
});
