import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  analyzeFunctionInputSchemas,
  evaluateProviderConstraints,
  validateProviderProfile,
  type ProviderConstraintPredicate,
  type ProviderProfile,
  type ProviderRequestFeature,
} from './index.js';

const ANTHROPIC_SCHEMA_PROFILE: ProviderProfile = {
  id: 'anthropic:test',
  provider: 'anthropic',
  dialect: 'anthropic.messages',
  capabilities: { function_tools: 'native' },
  usage: { inputTokens: 'cache_exclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' },
  functionInputSchema: { presence: 'required', nullability: 'non_null', topLevel: 'object' },
};

const PROFILE: ProviderProfile = {
  id: 'profile:test',
  provider: 'test',
  dialect: 'test.dialect',
  capabilities: {},
  usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' },
  constraints: [
    {
      code: 'provider.constraint.test.composite',
      when: {
        all: ['reasoning.manual'],
        any: ['tool_choice.required', 'tool_choice.named'],
        none: ['reasoning.adaptive'],
      },
      fidelity: 'unsupported',
      diagnostic: {
        path: '$.toolChoice',
        relatedPaths: ['$.reasoning'],
        feature: 'test composite',
        reason: 'The test combination is unsupported.',
      },
    },
    {
      code: 'provider.constraint.test.transform',
      when: { all: ['structured_output.synthetic_forced_tool'] },
      fidelity: 'unsupported',
      diagnostic: {
        path: '$.text.format',
        feature: 'synthetic structured output',
        reason: 'A private tool implements the requested schema.',
      },
    },
  ],
};

function features(...values: ProviderRequestFeature[]): ReadonlySet<ProviderRequestFeature> {
  return new Set(values);
}

describe('provider constraint evaluation', () => {


  it('fails closed on empty predicates and empty present clauses', () => {
    const invalid = (when: ProviderConstraintPredicate): ProviderProfile => ({
      ...PROFILE,
      constraints: [{
        code: 'provider.constraint.test.invalid',
        when,
        fidelity: 'unsupported',
        diagnostic: { path: '$', feature: 'invalid', reason: 'invalid' },
      }],
    });
    assert.throws(() => evaluateProviderConstraints(invalid({}), features()), /empty predicate/);
    assert.throws(() => evaluateProviderConstraints(invalid({ any: [] }), features()), /empty predicate clause/);
  });
});

describe('provider degradation policy', () => {
  const profile: ProviderProfile = {
    id: 'anthropic:degradation-test',
    provider: 'anthropic',
    dialect: 'anthropic.messages',
    capabilities: {},
    usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' },
    degradations: [{
      code: 'provider.degradation.test.verbosity',
      when: { all: ['text.verbosity'] },
      path: '$.text.verbosity',
      feature: 'text verbosity',
      action: 'omit',
      semantic: 'advisory',
      source: 'text.verbosity',
      target: 'provider_default',
      reason: 'The provider has no exact verbosity carrier.',
    }],
  };


  it('rejects degradation rules targeting mandatory identity carriers', () => {
    const rule = profile.degradations?.[0];
    if (rule === undefined) throw new Error('test profile missing degradation rule');
    for (const path of ['$.toolChoice', '$.parallelToolCalls', '$.text.format.type', '$.request.advisoryHint']) {
      assert.throws(() => validateProviderProfile({
        ...profile, degradations: [{ ...rule, path, action: 'forward_unhonoured' }],
      }), /outside the closed list/);
    }
    assert.throws(() => validateProviderProfile({
      ...profile,
      degradations: [{ ...rule, code: 'provider.degradation.test.id', path: '$.input[0].id' }],
    }), /mandatory semantics/);
    assert.throws(() => validateProviderProfile({
      ...profile,
      degradations: [{ ...rule, code: 'provider.degradation.test.tools', path: '$["tools"]' }],
    }), /mandatory semantics/);
    assert.throws(() => validateProviderProfile({
      ...profile,
      degradations: [{ ...rule, code: 'provider.degradation.test.tools-single', path: "$['tools']" }],
    }), /mandatory semantics/);
  });


  it('allows only advisory degradation of the reasoning summary request control', () => {
    const rule = profile.degradations?.[0];
    if (rule === undefined)
      throw new Error('test profile missing degradation rule');
    assert.doesNotThrow(() =>
      validateProviderProfile({
        ...profile,
        degradations: [
          {
            ...rule,
            code: 'provider.degradation.test.summary',
            path: '$.reasoning.summary',
          },
        ],
      }),
    );
    for (const path of ["$.reasoning['summary']", '$["reasoning"].summary']) {
      assert.doesNotThrow(() =>
        validateProviderProfile({
          ...profile,
          degradations: [
            {
              ...rule,
              code: `provider.degradation.test.summary.${path.length}`,
              path,
            },
          ],
        }),
      );
    }
    assert.throws(
      () =>
        validateProviderProfile({
          ...profile,
          degradations: [
            {
              ...rule,
              code: 'provider.degradation.test.effort',
              path: '$.reasoning.effort',
            },
          ],
        }),
      /mandatory semantics/,
    );
    assert.throws(
      () =>
        validateProviderProfile({
          ...profile,
          degradations: [
            {
              ...rule,
              code: 'provider.degradation.test.operational-summary',
              path: '$.reasoning.summary',
              semantic: 'operational',
            },
          ],
        }),
      /mandatory semantics/,
    );
  });

  it('rejects malformed degradation paths instead of substring-matching them', () => {
    const rule = profile.degradations?.[0];
    if (rule === undefined) throw new Error('test profile missing degradation rule');
    assert.throws(() => validateProviderProfile({
      ...profile,
      degradations: [{ ...rule, code: 'provider.degradation.test.malformed', path: '$[tools]' }],
    }), /invalid related path/);
  });

  it('rejects duplicate degradation codes during profile validation', () => {
    const rule = profile.degradations?.[0];
    if (rule === undefined) throw new Error('test profile missing degradation rule');
    assert.throws(() => validateProviderProfile({
      ...profile,
      degradations: [rule, { ...rule, path: '$.text.verbosity.secondary' }],
    }), /duplicate degradation code/);
  });
});


describe('provider function input-schema fidelity', () => {
  it('distinguishes omission, null, empty, type-less, and literal object schemas', () => {
    const tools = [
      { type: 'function' as const, name: 'omitted' },
      { type: 'function' as const, name: 'null', parameters: null },
      { type: 'function' as const, name: 'empty', parameters: {} },
      { type: 'function' as const, name: 'typeless', parameters: { anyOf: [{ type: 'object' }] } },
      { type: 'function' as const, name: 'array-type', parameters: { type: ['object'] } },
      { type: 'function' as const, name: 'object', parameters: { type: 'object', properties: {} } },
    ];
    const report = analyzeFunctionInputSchemas(
      ANTHROPIC_SCHEMA_PROFILE,
      tools.map((tool, index) => ({ tool, path: `$.tools[${index}].parameters` })),
    );
    assert.deepEqual(report.issues.map(({ code, path }) => ({ code, path })), [
      { code: 'provider.tool_schema.input_schema_required', path: '$.tools[0].parameters' },
      { code: 'provider.tool_schema.input_schema_non_null_required', path: '$.tools[1].parameters' },
      { code: 'provider.tool_schema.top_level_object_required', path: '$.tools[2].parameters' },
      { code: 'provider.tool_schema.top_level_object_required', path: '$.tools[3].parameters' },
      { code: 'provider.tool_schema.top_level_object_required', path: '$.tools[4].parameters' },
    ]);
    assert.equal(report.issues.every((issue) => issue.providerProfileId === 'anthropic:test'), true);
  });

  it('preserves general schemas for profiles that declare them and fails closed on missing semantics', () => {
    const permissive: ProviderProfile = {
      ...ANTHROPIC_SCHEMA_PROFILE,
      id: 'responses:test',
      functionInputSchema: { presence: 'optional', nullability: 'nullable', topLevel: 'general_json_schema' },
    };
    const tool = { type: 'function' as const, name: 'f', parameters: {} };
    assert.deepEqual(analyzeFunctionInputSchemas(permissive, [{ tool, path: '$.tools[0].parameters' }]).issues, []);
    const { functionInputSchema: _semantics, ...withoutSemantics } = permissive;
    assert.throws(() => validateProviderProfile({ ...withoutSemantics, id: 'invalid:test' }), /without functionInputSchema semantics/);
    assert.throws(() => validateProviderProfile({ ...permissive, continuationDomain: '   ' }), /empty continuationDomain/);
  });
});
