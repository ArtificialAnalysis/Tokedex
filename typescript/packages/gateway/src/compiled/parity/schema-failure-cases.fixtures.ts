// An Anthropic turn whose output never matched the request's schema, and a
// refusal in the cryptanalysis category, on every client API a Messages model
// serves.
import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';

import { sealArtifact } from '@tokedex/provider-configuration';

import { installedCatalogue, retainAuthorityClosure, servingAlone } from './authority.fixtures.js';
import type { DifferentialFamily } from './differential-cases.fixtures.js';
import type { ReferenceRun } from './gateway.fixtures.js';
import { onOneWire } from './selection.js';
import { nativeFixture, nativeResources } from './upstream.fixtures.js';

const MESSAGES = 'anthropic.messages';
const CHAT = 'openai.chat-completions';
const RESPONSES = 'openai.responses';
const FAILED = 'schema_enforcement_failed';
const PARTIAL = '{"key":"par';

const PARAMETERS = { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false };
const TOOLS: Record<string, any> = {
  [MESSAGES]: { name: 'lookup', strict: true, input_schema: PARAMETERS },
  [CHAT]: { type: 'function', function: { name: 'lookup', strict: true, parameters: PARAMETERS } },
  [RESPONSES]: { type: 'function', name: 'lookup', strict: true, parameters: PARAMETERS },
};

const request = (client: string, model: string): any => ({
  model, tools: [TOOLS[client]],
  ...(client === RESPONSES ? { input: 'Look up both keys.' } : { messages: [{ role: 'user', content: 'Look up both keys.' }] }),
  ...(client === MESSAGES ? { max_tokens: 64 } : {}),
});

type Block = 'text' | 'call' | 'interrupted call';

/** A Messages reply made of `blocks`; a buffered one leaves an interrupted call out, as Anthropic does. */
function reply(cell: any, streamed: boolean, blocks: readonly Block[], stop: string, details: any = null): any {
  const { json } = nativeFixture(cell, false);
  const call = (index: number) => ({ type: 'tool_use', id: `call_${index}`, name: 'lookup', input: { key: 'one' } });
  if (!streamed) {
    const content = blocks.flatMap((block, index): any[] => block === 'text' ? [{ type: 'text', text: 'Looking.' }] : block === 'call' ? [call(index)] : []);
    return { json: { ...json, content, stop_reason: stop, stop_sequence: null, stop_details: details } };
  }
  const events = [
    { type: 'message_start', message: { ...json, content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } },
    ...blocks.flatMap((block, index): any[] => block === 'text' ? [
      { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index, delta: { type: 'text_delta', text: 'Looking.' } },
      { type: 'content_block_stop', index },
    ] : [
      { type: 'content_block_start', index, content_block: { ...call(index), input: {} } },
      { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: block === 'call' ? '{"key":"one"}' : PARTIAL } },
      ...(block === 'call' ? [{ type: 'content_block_stop', index }] : []),
    ]),
    { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null, stop_details: details }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ];
  return { text: events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('') };
}

function build(): ReturnType<DifferentialFamily['build']> {
  const installed = onOneWire(installedCatalogue().compiled);
  const deployments = new Map<string, any>(installed.deployments.map((row: any) => [row.deploymentId, row]));
  const aliases = [MESSAGES, CHAT, RESPONSES].map((client) => {
    const selected = installed.deploymentGroups.find((group: any) => group.enabled && group.clientDialectId === client
      && singleWireOperation<any>(group).providerDialectId === MESSAGES
      && deployments.get(group.deploymentIds[0]).providerId === 'anthropic'
      && singleWireOperation<any>(group).fidelityAdmission.requestModes.includes('best_effort'));
    assert.ok(selected, `a ${client} Group over Anthropic's Messages API`);
    const { addressable: _addressable, ...group } = servingAlone(installed, selected, selected.deploymentIds[0]);
    return { ...group, groupId: `fixture-schema-${client}`, publicModelId: `fixture/schema-${nativeResources[client]}`, discovery: { listed: true } };
  });
  const { revision: _revision, contentDigest: _digest, ...base } = installed;
  const authority = retainAuthorityClosure(sealArtifact('compiled-provider-configuration.v1', { ...base, deploymentGroups: [...base.deploymentGroups, ...aliases] }), aliases.map((group) => group.groupId));
  const cases: any[] = [];
  for (const group of aliases) {
    const client: string = group.clientDialectId;
    const cell = { dialect: MESSAGES, upstreamModelId: deployments.get(group.deploymentIds[0]).upstreamModelId };
    const add = (name: string, streamed: boolean, fidelity: string, fixture: any, fields: any): void => {
      cases.push({
        name: `${name} on ${nativeResources[client]} ${fidelity} ${streamed ? 'stream' : 'buffered'}`, cell, fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity },
        operation: `native.${nativeResources[client]}.${streamed ? 'stream' : 'create'}`, input: request(client, group.publicModelId), calls: 1, fixtures: [fixture], ...fields,
      });
    };
    for (const streamed of [false, true]) {
      const calls: readonly Block[] = streamed ? ['text', 'call', 'interrupted call'] : ['text', 'call'];
      const refused = streamed ? { accepted: false, streamErrorCode: 'unsupported', streamIssuePath: '$.termination' } : { accepted: false, errorStatus: 422, issuePath: '$.termination' };
      const nothingToRun = ({ golden, results }: ReferenceRun): void => {
        const seen = JSON.stringify([golden.exchanges[0]!.response, results[0]]);
        assert.ok(seen.includes(FAILED));
        for (const final of ['function_call_arguments.done', '"finish_reason":"tool_calls"', '"finish_reason":"length"', 'response.completed', 'response.incomplete']) assert.ok(!seen.includes(final), final);
      };
      if (client === MESSAGES) {
        add('completed and interrupted calls', streamed, 'strict', reply(cell, streamed, calls, FAILED), {
          accepted: true, checkGateway: ({ results }: ReferenceRun) => {
            const seen = JSON.stringify(results[0]);
            assert.ok(seen.includes(`"stop_reason":"${FAILED}"`));
            if (streamed) assert.deepEqual((results[0] as any[]).filter((event) => event.type === 'content_block_stop').map((event) => event.index), [0, 1]);
          },
        });
      } else {
        for (const fidelity of ['strict', 'best_effort']) {
          add('no call', streamed, fidelity, reply(cell, streamed, ['text'], FAILED), {
            accepted: true, checkGateway: ({ results }: ReferenceRun) => {
              const result = results[0] as any;
              const last = streamed ? result.at(-1) : result;
              assert.ok(JSON.stringify(result).includes('Looking.'));
              assert.equal(last['x-tokedex-fidelity-v1'].policy, fidelity);
              assert.equal(last['x-tokedex-fidelity-v1'].degradations.at(-1).source, FAILED);
              if (client === CHAT) {
                assert.ok(JSON.stringify(result).includes('"finish_reason":"length"'));
                if (streamed) assert.deepEqual(last.choices, []);
              } else {
                if (streamed) assert.equal(last.type, 'response.incomplete');
                assert.equal((streamed ? last.response : last).incomplete_details.reason, 'max_output_tokens');
              }
            },
          });
          if (client === RESPONSES) {
            add('stored without a call', streamed, fidelity, reply(cell, streamed, ['text'], FAILED), {
              accepted: true, calls: 2, steps: [
                { operation: streamed ? 'responses.stream' : 'responses.create', input: { ...request(client, group.publicModelId), store: true } },
                { operation: 'responses.create', input: { model: group.publicModelId, input: 'Try again.', previous_response_id: '$previous', store: false } },
              ],
              fixtures: [reply(cell, streamed, ['text'], FAILED), nativeFixture(cell, false)],
              checkGateway: ({ upstream }: ReferenceRun) => {
                const sent = JSON.stringify((upstream[1]!.body as any).messages);
                assert.ok(sent.includes('Look up both keys.') && sent.includes('Try again.') && !sent.includes('Looking.'));
              },
            });
          }
          if (streamed) add('only interrupted call', true, fidelity, reply(cell, true, ['text', 'interrupted call'], FAILED), { ...refused, checkGateway: nothingToRun });
          add('completed and interrupted calls', streamed, fidelity, reply(cell, streamed, calls, FAILED), { ...refused, checkGateway: nothingToRun });
        }
        // The same interrupted call after a token limit is an ordinary cut-short turn.
        if (streamed) add('interrupted call at the token limit', true, 'strict', reply(cell, true, ['text', 'interrupted call'], 'max_tokens'), {
          accepted: true, checkGateway: ({ results }: ReferenceRun) => {
            const seen = JSON.stringify(results[0]);
            assert.ok(seen.includes(client === CHAT ? '"finish_reason":"length"' : '"reason":"max_output_tokens"'));
            assert.ok(!seen.includes('function_call_arguments.done'));
          },
        });
      }
      add('cryptanalysis refusal', streamed, 'strict', reply(cell, streamed, ['text'], 'refusal', { type: 'refusal', category: 'cryptanalysis', explanation: null }), {
        accepted: true, checkGateway: ({ results }: ReferenceRun) => {
          assert.equal(JSON.stringify(results[0]).includes('"category":"cryptanalysis"'), client === MESSAGES);
        },
      });
    }
    if (client === RESPONSES) {
      add('two completed calls', true, 'strict', reply(cell, true, ['text', 'call', 'call'], 'tool_use'), {
        accepted: true, checkGateway: ({ results }: ReferenceRun) => {
          const events = results[0] as any[];
          assert.deepEqual(events.map((event) => event.sequence_number), events.map((event) => event.sequence_number).toSorted((left, right) => left - right));
          assert.equal(events.filter((event) => event.type === 'response.output_item.done' && event.item.type === 'function_call').length, 2);
          assert.equal(events.at(-1).type, 'response.completed');
        },
      });
    }
  }
  return { authority, cases };
}

export const SCHEMA_FAILURE_FAMILY: DifferentialFamily = {
  family: 'schema-failure', modes: ['embedded', 'gateway-client'],
  test: 'all SDK paths pass a schema failure on to Messages and never present its turn as usable anywhere else', build,
};
