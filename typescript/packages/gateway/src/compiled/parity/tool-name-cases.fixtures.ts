// A Responses client declares a custom tool on a model whose API is sent it as
// a function. The answer names a function either way, so a tool that takes the
// custom tool's name is refused before a provider is called, and a call comes
// back as the tool it names when no tool shares that name.
import type { CompiledGroupOperation } from '@tokedex/provider-configuration';
import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';

import { installedCatalogue, retainAuthorityClosure } from './authority.fixtures.js';
import type { DifferentialFamily } from './differential-cases.fixtures.js';
import type { ReferenceRun } from './gateway.fixtures.js';
import { onOneWire } from './selection.js';
import { nativeRequest, nativeToolFixture } from './upstream.fixtures.js';

const RESPONSES = 'openai.responses';
const APIS = [
  ['Chat', 'openai.chat-completions'], ['Messages', 'anthropic.messages.conversation'], ['Gemini', 'google.generate-content'],
  ['xAI', 'xai.responses.conversation'], ['Cohere', 'cohere.chat'],
] as const;

const fn = (name: string): any => ({ type: 'function', name, parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false } });
const custom = (name: string): any => ({ type: 'custom', name });

function build(): ReturnType<DifferentialFamily['build']> {
  const installed: any = onOneWire(installedCatalogue().compiled);
  const groups = APIS.map(([api, domain]) => {
    const group = installed.deploymentGroups.find((row: any) => {
      const operation = singleWireOperation<CompiledGroupOperation>(row);
      return row.enabled && row.addressable !== false && row.clientDialectId === RESPONSES && row.deploymentIds.length === 1
        && [operation.continuationDomainId, operation.providerDialectId].includes(domain) && row.capabilities.includes('tools.custom-roundtrip')
        && operation.fidelityAdmission.degradationDecisions.some((decision: any) => decision.clientDialectId === row.clientDialectId && decision.when.semanticFeatureId === 'operational.custom-tool');
    });
    assert.ok(group, `a Responses Group on ${api} with one member that sends custom tools as functions`);
    const { upstreamModelId } = installed.deployments.find((row: any) => row.deploymentId === group.deploymentIds[0]);
    return { api, model: group.publicModelId, groupId: group.groupId, cell: { dialect: singleWireOperation<CompiledGroupOperation>(group).providerDialectId, upstreamModelId } };
  });
  const cases: any[] = [];
  const add = ({ api, model, cell }: typeof groups[number], name: string, streamed: boolean, tools: readonly any[], outcome: Record<string, unknown>): void => {
    cases.push({
      name: `${api} ${name} ${streamed ? 'stream' : 'buffered'}`, cell, operation: `responses.${streamed ? 'stream' : 'create'}`,
      fidelity: 'best_effort', nativeHeaders: { 'x-tokedex-fidelity-policy': 'best_effort' },
      input: { ...nativeRequest({ clientDialect: RESPONSES, model }, streamed), tools }, ...outcome,
    });
  };
  const refused = (index: number) => ({ accepted: false, calls: 0, fixtures: [], errorStatus: 422, issuePath: `$.tools[${index}].name` });
  for (const group of groups) {
    for (const streamed of [false, true]) add(group, 'function then custom tool with its name', streamed, [fn('lookup'), custom('lookup')], refused(1));
    add(group, 'custom tool then function with its name', false, [custom('lookup'), fn('note'), fn('lookup')], refused(2));
    add(group, 'two custom tools with one name', false, [custom('lookup'), custom('lookup')], refused(1));
  }
  const gemini = groups.find(({ api }) => api === 'Gemini')!;
  for (const streamed of [false, true]) for (const [name, tools, args, type] of [
    ['calls the function beside a custom tool', [fn('lookup'), custom('note')], '{"key":"value"}', 'function_call'],
    ['calls one of two functions with one name beside a custom tool', [fn('lookup'), fn('lookup'), custom('note')], '{"key":"value"}', 'function_call'],
    ['calls the custom tool beside a function', [fn('note'), custom('lookup')], '{"input":"value"}', 'custom_tool_call'],
  ] as const) add(gemini, name, streamed, tools, {
    accepted: true, calls: 1, fixtures: [nativeToolFixture(gemini.cell, streamed, args)],
    checkGateway: ({ golden, upstream }: ReferenceRun) => {
      const sent = (upstream[0]!.body as any).tools[0].functionDeclarations.map((tool: any) => tool.name);
      assert.deepEqual(sent, tools.map((tool) => tool.name));
      assert.ok(JSON.stringify(golden.outcome).includes(`"type":"${type}"`), JSON.stringify(golden.outcome));
    },
  });
  return { authority: retainAuthorityClosure(installed, groups.map(({ groupId }) => groupId)), cases };
}

export const TOOL_NAME_FAMILY: DifferentialFamily = {
  family: 'shared-tool-names', modes: ['embedded', 'gateway-client'],
  test: 'a tool that takes the name of a custom tool sent as a function is refused before dispatch, and other calls come back as the tool they name',
  build,
};
