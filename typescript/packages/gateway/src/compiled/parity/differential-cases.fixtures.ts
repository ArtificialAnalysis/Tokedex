// The individually authored gateway comparisons, each with the narrowed
// authority its Groups need. A `checkGateway` closure
// states what the reference itself must show; the SDK drivers then match the
// golden it wrote.
import type { CompiledGroupOperation } from '@tokedex/provider-configuration';
import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { COHERE_REASONING_CONTRACT } from '@tokedex/codecs/cohere';
import { promptCacheAffinity } from '@tokedex/core/provider-utils';
import { openAiCompatibleHost } from '@tokedex/openai-compatible';
import { resolveAuthProfile } from '@tokedex/provider-runtime-assets/trusted-composition';

import { fixtureCredentials, installedCatalogue, retainAuthorityClosure, servingAlone, withDeployments, withGroups, type NativeData } from './authority.fixtures.js';
import { qualificationAuthority } from './catalogue.fixtures.js';
import { FIXTURE_PROVIDER_KEY } from './corpus.fixtures.js';
import type { ReferenceRun } from './gateway.fixtures.js';
import { PARITY_OWNER_KEY } from './gateway.fixtures.js';
import { onOneWire } from './selection.js';
import { nativeFixture, nativeRequest, nativeToolFixture } from './upstream.fixtures.js';

/** A family with its own authority and cases; `checkGateway` closures run on the reference only. */
export interface DifferentialFamily {
  readonly family: string;
  readonly test: string;
  readonly modes: readonly ('embedded' | 'gateway-client')[];
  readonly build: (data: NativeData) => { readonly authority: any; readonly credentials?: Record<string, string>; readonly cases: readonly any[] };
}

const installed = (mixedWire?: string): any => onOneWire(installedCatalogue().compiled, mixedWire);
const deploymentsOf = (authority: any): Map<string, any> => new Map(authority.deployments.map((row: any) => [row.deploymentId, row]));

export const DIFFERENTIAL_FAMILIES: readonly DifferentialFamily[] = [
  {
    family: 'alternate-tool-custody', modes: ['embedded', 'gateway-client'],
    test: 'a signed tool result returns to its issuing transport while the primary is ready',
    build: () => {
      const source = installed();
      const primary = source.deploymentGroups.find((group: any) => group.clientDialectId === 'openai.chat-completions'
        && group.routing.whenUnavailableGroupId);
      const alternate = source.deploymentGroups.find((group: any) => group.groupId === primary.routing.whenUnavailableGroupId);
      const deployment = deploymentsOf(source).get(alternate.deploymentIds[0]);
      const cell = { dialect: singleWireOperation<any>(alternate).providerDialectId, upstreamModelId: deployment.upstreamModelId,
        clientDialect: primary.clientDialectId, model: primary.publicModelId };
      const input = nativeRequest(cell, false, true);
      const pin = { providers: [deployment.providerId], nativeHeaders: { 'x-tokedex-provider': deployment.providerId } };
      const operation = 'chat.completions.create';
      const messages = [...input.messages, { role: 'assistant', content: null, tool_calls: [{ id: '$nativeCallId', type: 'function',
        function: { name: 'lookup', arguments: '{"key":"value"}' } }] }, { role: 'tool', tool_call_id: '$nativeCallId', content: 'found' }];
      return {
        authority: retainAuthorityClosure(source, [primary.groupId, alternate.groupId]),
        cases: [true, false].map((pinned) => ({
          name: pinned ? 'provider pinned on both turns' : 'tool handle pins the second turn', cell, accepted: true, calls: 2,
          steps: [{ operation, input, ...pin }, { operation, input: { ...input, messages }, ...(pinned ? pin : {}) }],
          fixtures: [nativeToolFixture(cell, false), nativeFixture(cell, false)],
          checkGateway: ({ upstream }: ReferenceRun) => {
            assert.equal(upstream[1]!.url, upstream[0]!.url);
            const parts = (upstream[1]!.body as any).contents.flatMap((turn: any) => turn.parts);
            assert.ok(parts.some((part: any) => part.functionCall?.name === 'lookup' && part.thoughtSignature === 'U0lHTkVE'));
            assert.ok(parts.some((part: any) => part.functionResponse?.name === 'lookup'));
          },
        })),
      };
    },
  },
  {
    family: 'effort', modes: ['embedded', 'gateway-client'],
    test: 'Messages named tools preserve the Group effort on Chat hosts with a different default',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === 'anthropic.messages' && singleWireOperation<any>(row).providerDialectId === 'openai.chat-completions'
        && row.capabilities.includes('tools.named-function-choice')
        && row.defaultReasoningEffort && row.deploymentIds.length === 1
        && deployments.get(row.deploymentIds[0]).operations.some((operation: any) => operation.operationId === singleWireOperation<any>(row).operationId
          && operation.hostDefaultReasoningEffort && operation.hostDefaultReasoningEffort !== row.defaultReasoningEffort));
      assert.ok(group, 'reviewed Messages-to-Chat Group with named tool choice and a different host default');
      const cell = { dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: deployments.get(group.deploymentIds[0]).upstreamModelId };
      const input = { model: group.publicModelId, messages: [{ role: 'user', content: 'Call lookup.' }], max_tokens: 64,
        tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } }],
        tool_choice: { type: 'tool', name: 'lookup' } };
      return {
        authority: retainAuthorityClosure(source, [group.groupId]),
        cases: [false, true].map((streamed) => ({
          name: `named tool ${streamed ? 'stream' : 'create'}`, cell, operation: `messages.${streamed ? 'stream' : 'create'}`, input,
          accepted: true, fixtures: [nativeToolFixture(cell, streamed)],
          // The Group's own effort, not the host's default, reaches the Chat host.
          upstreamBody: { reasoning_effort: group.defaultReasoningEffort },
        })),
      };
    },
  },
  {
    family: 'explicit-default-effort', modes: ['embedded', 'gateway-client'],
    test: 'an explicit Group default survives automatic tools and refuses incompatible forced choices before dispatch',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const requiresOff = (id: string, operationId: string) => deployments.get(id).operations.some((op: any) => op.operationId === operationId
        && op.fidelityAdmission.degradationDecisions.some((rule: any) => rule.degradationId === 'pin-reasoning-effort-none-with-forced-tool-choice'));
      const spanning = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === 'openai.chat-completions' && singleWireOperation<CompiledGroupOperation>(row).providerDialectId === 'openai.chat-completions'
        && row.alwaysSendDefaultReasoningEffort && row.defaultReasoningEffort === 'max'
        && row.deploymentIds.some((id: string) => requiresOff(id, singleWireOperation<CompiledGroupOperation>(row).operationId)));
      assert.ok(spanning, 'a Chat Group that sends Max, with a member that requires reasoning off for forced calls');
      // A sibling that reasons through a forced call would serve it, so the member answers alone.
      const group = servingAlone(source, spanning, spanning.deploymentIds.find((id: string) => requiresOff(id, singleWireOperation<CompiledGroupOperation>(spanning).operationId)));
      const authority = retainAuthorityClosure(withGroups(source, [group]), [group.groupId]);
      const members = group.deploymentIds.map((id: string) => deployments.get(id));
      const cellFor = (member: any) => ({ dialect: singleWireOperation<CompiledGroupOperation>(group).providerDialectId, upstreamModelId: member.upstreamModelId });
      const input = { model: group.publicModelId, messages: [{ role: 'user', content: 'Call lookup.' }], max_completion_tokens: 64,
        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } } }] };
      return {
        authority,
        cases: [false, true].flatMap((streamed) => {
          const mode = streamed ? 'stream' : 'create';
          const operation = `chat.completions.${mode}`;
          return [
            ...members.map((member: any) => ({
              name: `automatic ${mode} on ${member.providerId}`, operation, cell: cellFor(member),
              providers: [member.providerId], nativeHeaders: { 'x-tokedex-provider': member.providerId },
              input: { ...input, tool_choice: 'auto' }, accepted: true, fixtures: [nativeToolFixture(cellFor(member), streamed)],
              upstreamBody: { reasoning_effort: 'max' },
            })),
            ...['strict', 'best_effort'].flatMap((fidelity) => ['required', { type: 'function', function: { name: 'lookup' } }].map((choice) => ({
              name: `${fidelity} ${typeof choice === 'string' ? choice : 'named'} ${mode}`, operation, cell: cellFor(members[0]),
              input: { ...input, tool_choice: choice }, fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity },
              accepted: false, calls: 0, fixtures: [],
            }))),
            { name: `explicit off required ${mode}`, operation, cell: cellFor(members[0]),
              input: { ...input, reasoning_effort: 'none', tool_choice: 'required' },
              accepted: true, fixtures: [nativeToolFixture(cellFor(members[0]), streamed)],
              upstreamBody: { reasoning_effort: 'none', tool_choice: 'required' } },
          ];
        }),
      };
    },
  },
  {
    family: 'forced-choice-effort', modes: ['embedded', 'gateway-client'],
    test: 'a forced tool choice reaches a member that reasons only without one at best effort with effort none, and is refused there under strict',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const pin = 'pin-reasoning-effort-none-with-forced-tool-choice';
      const pins = (id: string) => deployments.get(id)?.operations.some((operation: any) => operation.operationId === 'chat.completions'
        && operation.fidelityAdmission.degradationDecisions.some((decision: any) => decision.degradationId === pin)) === true;
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === 'openai.chat-completions' && singleWireOperation<any>(row).providerDialectId === 'openai.chat-completions'
        && row.deploymentIds.some(pins));
      assert.ok(group, 'a reviewed Chat member that takes a forced tool choice only with effort none');
      const authority = retainAuthorityClosure(source, [group.groupId]);
      const member = authority.deployments.find((row: any) => pins(row.deploymentId));
      const allRequireOff = group.deploymentIds.every(pins);
      const cell = { dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: member.upstreamModelId };
      const input = { model: group.publicModelId, messages: [{ role: 'user', content: 'Call lookup.' }], max_completion_tokens: 64, reasoning_effort: 'high',
        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } } }],
        tool_choice: 'required' };
      const pinned = (fidelity: string) => ({ fidelity, providers: [member.providerId],
        nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity, 'x-tokedex-provider': member.providerId } });
      // Whether the member keeps parallel_tool_calls: false exactly, as its reviewed control binding says.
      const { registries } = installedCatalogue();
      const parallelOff = new Set(registries.behaviorContract.behaviorContracts
        .filter((row: any) => row.capabilityId === 'tools.parallel-calls-disabled').map((row: any) => row.behaviorContractId));
      const domains = new Map<string, any>(registries.behaviorContract.parameterDomains.map((row: any) => [row.parameterDomainId, row]));
      const keepsParallelOff = member.operations.find((operation: any) => operation.operationId === 'chat.completions').effectiveBehaviorBindings
        .filter((binding: any) => parallelOff.has(binding.behaviorContractId)).flatMap((binding: any) => binding.parameterBindings)
        .some((parameter: any) => parameter.parameterId === 'control.honoring' && domains.get(parameter.parameterDomainId).domain.values.includes('EXACT'));
      assert.ok(!keepsParallelOff, 'the member also refuses parallel_tool_calls: false under strict');
      return {
        authority,
        cases: [
          // Strict can fall back only when a sibling supports the requested effort with forced choice.
          { name: 'strict create on the member', cell, operation: 'chat.completions.create', input, ...pinned('strict'),
            accepted: false, calls: 0, fixtures: [] },
          // Both settings are refused in one answer, so leaving out parallel_tool_calls does not
          // lead straight to the reasoning refusal. Only the member has a key, so its refusal answers.
          { name: 'strict create on the member names every setting it refuses', cell, operation: 'chat.completions.create',
            input: { ...input, parallel_tool_calls: false }, ...pinned('strict'),
            credentials: fixtureCredentials({ ...authority, deployments: [member] }, FIXTURE_PROVIDER_KEY),
            accepted: false, calls: 0, fixtures: [], issuePath: '$.reasoning.effort', messagePath: '$.parallelToolCalls' },
          { name: 'strict create on the Group', cell, operation: 'chat.completions.create', input, fidelity: 'strict',
            nativeHeaders: { 'x-tokedex-fidelity-policy': 'strict' },
            ...(allRequireOff ? { accepted: false, calls: 0, fixtures: [] } : {
              accepted: true, fixtures: [nativeToolFixture(cell, false)],
              upstreamBody: { reasoning_effort: 'high', tool_choice: 'required' },
            }),
            checkGateway: ({ upstream }: ReferenceRun) => {
              if (allRequireOff) return assert.equal(upstream.length, 0);
              assert.equal(upstream.length, 1);
              assert.ok(!upstream[0]!.url.startsWith(member.providerApiOrigin), `a sibling serves: ${upstream[0]!.url}`);
            } },
          ...[false, true].map((streamed) => ({
            name: `best effort ${streamed ? 'stream' : 'create'} on the member`, cell, operation: `chat.completions.${streamed ? 'stream' : 'create'}`,
            input, ...pinned('best_effort'),
            accepted: true, fixtures: [nativeToolFixture(cell, streamed)],
            // The forced choice is sent unchanged, with reasoning stated off.
            upstreamBody: { reasoning_effort: 'none', tool_choice: 'required' },
          })),
        ],
      };
    },
  },
  {
    family: 'forced-tool-choice', modes: ['embedded', 'gateway-client'],
    test: 'a forced tool choice reaches a member only as its reviewed authority allows, and is refused before any provider call otherwise',
    build: () => {
      const source = installed('anthropic.messages');
      const deployments = deploymentsOf(source);
      const { registries } = installedCatalogue();
      const contracts = new Map<string, any>(registries.behaviorContract.behaviorContracts.map((row: any) => [row.behaviorContractId, row]));
      const domains = new Map<string, any>(registries.behaviorContract.parameterDomains.map((row: any) => [row.parameterDomainId, row]));
      const chat = 'openai.chat-completions', responses = 'openai.responses', messages = 'anthropic.messages';
      const controls = {
        named: { capabilityId: 'tools.named-function-choice' },
        required: { capabilityId: 'tools.required-choice' },
      } as const;
      type Choice = keyof typeof controls;
      const choices = Object.keys(controls) as Choice[];
      const operationOf = (group: any, id: string) => deployments.get(id)?.operations.find((operation: any) => operation.operationId === singleWireOperation<CompiledGroupOperation>(group).operationId);
      const bindsControl = (bindings: readonly any[], capabilityId: string) => bindings.filter((binding: any) => contracts.get(binding.behaviorContractId)?.capabilityId === capabilityId);
      // How a member's own bindings honour a control its Group binds: exactly, only with a reviewed loss, or with no authority at all.
      const authority = (group: any, id: string, choice: Choice): 'exact' | 'loss' | 'missing' => {
        const { capabilityId } = controls[choice];
        const operation = operationOf(group, id);
        const grouped = new Set(bindsControl(singleWireOperation<CompiledGroupOperation>(group).effectiveBehaviorBindings, capabilityId).map((binding: any) => binding.behaviorContractId));
        const honoring = operation.effectiveBehaviorBindings.filter((binding: any) => grouped.has(binding.behaviorContractId))
          .flatMap((binding: any) => binding.parameterBindings).filter((parameter: any) => parameter.parameterId === 'control.honoring');
        if (honoring.length === 0) return 'missing';
        return honoring.every((parameter: any) => domains.get(parameter.parameterDomainId)?.domain.values.includes('EXACT')) ? 'exact' : 'loss';
      };
      const groups = source.deploymentGroups.filter((row: any) => row.enabled && row.addressable !== false
        && row.deploymentIds.every((id: string) => deployments.get(id)?.enabled));
      // A Chat Group and its member, pinned by provider, whose authority for both forced choices is the one named.
      const servedBy = (state: string) => {
        const holds = (row: any, id: string) => choices.every((choice) => authority(row, id, choice) === state);
        const group = groups.find((row: any) => row.clientDialectId === chat && singleWireOperation<CompiledGroupOperation>(row).providerDialectId === chat
          && row.deploymentIds.some((id: string) => holds(row, id)));
        assert.ok(group, `a Chat Group with a member whose authority for a forced choice is ${state}`);
        return { group, member: deployments.get(group.deploymentIds.find((id: string) => holds(group, id))) };
      };
      const unverified = servedBy('missing');
      const lossy = servedBy('loss');
      const exact = servedBy('exact');
      // A native Responses member binds no classified control: the provider honours the choice it is sent.
      const unbound = (row: any, id: string) => choices.every((choice) => bindsControl(operationOf(row, id).effectiveBehaviorBindings, controls[choice].capabilityId).length === 0);
      const nativeGroup = groups.find((row: any) => row.clientDialectId === responses && singleWireOperation<CompiledGroupOperation>(row).providerDialectId === responses
        && bindsControl(singleWireOperation<CompiledGroupOperation>(row).effectiveBehaviorBindings, controls.named.capabilityId).length > 0 && row.deploymentIds.some((id: string) => unbound(row, id)));
      assert.ok(nativeGroup, 'a native Responses Group with a member that binds no classified tool choice');
      const native = { group: nativeGroup, member: deployments.get(nativeGroup.deploymentIds.find((id: string) => unbound(nativeGroup, id))) };
      // A Messages model whose reviewed wire takes a control but ignores it.
      const ignoring = (field: string) => {
        const group = groups.find((row: any) => row.clientDialectId === messages && singleWireOperation<CompiledGroupOperation>(row).providerDialectId === messages
          && row.deploymentIds.some((id: string) => deployments.get(id).native?.messagesWire?.[field] === 'ignored'));
        assert.ok(group, `a Messages Group with a member whose wire ignores ${field}`);
        return { group, member: deployments.get(group.deploymentIds.find((id: string) => deployments.get(id).native?.messagesWire?.[field] === 'ignored')) };
      };
      const ignoredChoice = ignoring('toolChoice');
      const ignoredParallel = ignoring('parallelToolUse');
      const ignoredStop = ignoring('stopSequences');
      const ignoredBudget = ignoring('thinkingBudget');
      const schemaLoss = (row: any, id: string) => {
        const honoring = bindsControl(operationOf(row, id)?.effectiveBehaviorBindings ?? [], 'output.json-schema')
          .flatMap((binding: any) => binding.parameterBindings).filter((parameter: any) => parameter.parameterId === 'control.honoring');
        return honoring.length > 0 && honoring.every((parameter: any) => !domains.get(parameter.parameterDomainId)?.domain.values.includes('EXACT'));
      };
      const ignoredSchemaGroup = groups.find((row: any) => row.clientDialectId === messages && singleWireOperation<CompiledGroupOperation>(row).providerDialectId === messages
        && row.deploymentIds.some((id: string) => schemaLoss(row, id)));
      assert.ok(ignoredSchemaGroup, 'a Messages Group with a member whose host ignores a JSON schema');
      const ignoredSchema = { group: ignoredSchemaGroup, member: deployments.get(ignoredSchemaGroup.deploymentIds.find((id: string) => schemaLoss(ignoredSchemaGroup, id))) };
      const lookup = { name: 'lookup', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } };
      const chatChoice = { named: { type: 'function', function: { name: 'lookup' } }, required: 'required' };
      const responsesChoice = { named: { type: 'function', name: 'lookup' }, required: 'required' };
      const messagesChoice = { named: { type: 'tool', name: 'lookup' }, required: { type: 'any' } };
      const cellOf = (group: any, member = deployments.get(group.deploymentIds[0])) => ({ dialect: singleWireOperation<CompiledGroupOperation>(group).providerDialectId, upstreamModelId: member.upstreamModelId });
      const policy = (fidelity: string, member?: any) => ({ fidelity, ...(member === undefined ? {} : { providers: [member.providerId] }),
        nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity, ...(member === undefined ? {} : { 'x-tokedex-provider': member.providerId }) } });
      const deliveries = [false, true];
      const delivery = (streamed: boolean) => (streamed ? 'stream' : 'create');
      const chatInput = (group: any, choice: Choice, streamed: boolean) => ({ model: group.publicModelId, messages: [{ role: 'user', content: 'Call lookup.' }],
        max_completion_tokens: 64, tools: [{ type: 'function', function: lookup }], tool_choice: chatChoice[choice],
        ...(streamed ? { stream_options: { include_usage: true } } : {}) });
      const refused = (path: string) => ({ accepted: false, calls: 0, fixtures: [], errorStatus: 422, issuePath: path });
      // A pin to the one member of several that cannot take the request answers that no requested provider serves it.
      const refusedOn = ({ group }: any, path: string) => (group.deploymentIds.length > 1 ? { accepted: false, calls: 0, fixtures: [] } : refused(path));
      const sent = (cell: any, streamed: boolean, upstreamBody: any) => ({ accepted: true, fixtures: [nativeToolFixture(cell, streamed)], upstreamBody });
      const cases: any[] = [];
      const onChat = ({ group, member }: any, choice: Choice, streamed: boolean, fidelity: string) => ({ cell: cellOf(group, member),
        operation: `chat.completions.${delivery(streamed)}`, input: chatInput(group, choice, streamed), ...policy(fidelity, member) });
      for (const choice of choices) for (const streamed of deliveries) {
        // No loss stands in for a forced choice: a text answer cannot replace the call, so best effort refuses it too.
        for (const fidelity of ['strict', 'best_effort']) {
          cases.push({ name: `${choice} choice without reviewed authority ${fidelity} ${delivery(streamed)}`,
            ...onChat(unverified, choice, streamed, fidelity), ...refusedOn(unverified, '$.toolChoice') });
          cases.push({ name: `${choice} choice with a reviewed loss ${fidelity === 'strict' ? 'strict' : 'best effort'} ${delivery(streamed)}`,
            ...onChat(lossy, choice, streamed, fidelity), ...refusedOn(lossy, '$.toolChoice') });
        }
        cases.push({ name: `${choice} choice honoured exactly strict ${delivery(streamed)}`, ...onChat(exact, choice, streamed, 'strict'),
          ...sent(cellOf(exact.group, exact.member), streamed, { tool_choice: chatChoice[choice] }) });
        cases.push({ name: `${choice} choice on a native Responses member strict ${delivery(streamed)}`, cell: cellOf(native.group, native.member),
          operation: `responses.${delivery(streamed)}`, input: { model: native.group.publicModelId, input: 'Call lookup.', store: false, max_output_tokens: 64,
            tools: [{ type: 'function', ...lookup }], tool_choice: responsesChoice[choice] }, ...policy('strict', native.member),
          ...sent(cellOf(native.group, native.member), streamed, { tool_choice: responsesChoice[choice] }) });
        const { group, member } = ignoredChoice;
        const input = { model: group.publicModelId, messages: [{ role: 'user', content: 'Call lookup.' }], max_tokens: 64,
          tools: [{ name: 'lookup', input_schema: lookup.parameters }], tool_choice: messagesChoice[choice] };
        for (const fidelity of ['strict', 'best_effort']) {
          cases.push({ name: `${choice} choice a Messages wire ignores ${fidelity === 'strict' ? 'strict' : 'best effort'} ${delivery(streamed)}`, cell: cellOf(group, member),
            operation: `messages.${delivery(streamed)}`, input, ...policy(fidelity, member), ...refused('$.toolChoice') });
        }
      }
      // Disabled parallel tool use a Messages wire ignores: strict refuses it, best effort sends it unchanged and reports the loss.
      // Stop sequences it ignores go to a reasoning model, whose answer the Router cuts itself under either policy.
      const wireControls = [
        { name: 'disabled parallel tool use', ...ignoredParallel, path: '$.parallelToolCalls', cut: false,
          fields: { tools: [{ name: 'lookup', input_schema: lookup.parameters }], tool_choice: { type: 'auto', disable_parallel_tool_use: true } } },
        { name: 'stop sequences', ...ignoredStop, path: '$.stop', cut: true, fields: { stop_sequences: ['END'] } },
        { name: 'a manual thinking budget', ...ignoredBudget, path: '$.reasoning.budgetTokens', cut: false,
          fields: { max_tokens: 2048, thinking: { type: 'enabled', budget_tokens: 1024 } } },
      ];
      for (const { name, group, member, path, cut, fields } of wireControls) for (const fidelity of ['strict', 'best_effort']) {
        const cell = cellOf(group, member);
        cases.push({ name: `${name} a Messages wire ignores ${fidelity}`, cell, operation: 'messages.create',
          input: { model: group.publicModelId, messages: [{ role: 'user', content: 'Call lookup.' }], max_tokens: 64, ...fields }, ...policy(fidelity, member),
          ...(fidelity === 'strict' && !cut ? refused(path) : { accepted: true, fixtures: [nativeFixture(cell, false)] }) });
      }
      for (const fidelity of ['strict', 'best_effort']) {
        const { group, member } = ignoredSchema;
        const cell = cellOf(group, member);
        const format = { type: 'json_schema', schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false } };
        cases.push({ name: `a JSON schema a Messages host ignores ${fidelity}`, cell, operation: 'messages.create',
          input: { model: group.publicModelId, messages: [{ role: 'user', content: 'Name a city.' }], max_tokens: 64, output_config: { format } }, ...policy(fidelity, member),
          ...(fidelity === 'strict' ? refusedOn(ignoredSchema, '$.output_config.format.schema') : { accepted: true, fixtures: [nativeFixture(cell, false)] }) });
      }
      // A host that bounds thinking by its own field gets the budget there too, from a Messages caller and a translated one.
      const budgetFields = [messages, responses].map((dialect) => {
        const reads = (id: string) => deployments.get(id)?.native?.messagesWire?.thinkingBudgetField !== undefined;
        const group = groups.find((row: any) => row.clientDialectId === dialect && row.deploymentIds.some(reads));
        assert.ok(group, `a ${dialect} Group with a member that reads a thinking budget from its own field`);
        return { dialect, group, member: deployments.get(group.deploymentIds.find(reads)) };
      });
      for (const { dialect, group, member } of budgetFields) {
        const cell = cellOf(group, member);
        cases.push({ name: `a thinking budget in the field its host reads from ${dialect === messages ? 'Messages' : 'Responses'} strict`, cell,
          operation: dialect === messages ? 'messages.create' : 'responses.create',
          input: dialect === messages
            ? { model: group.publicModelId, messages: [{ role: 'user', content: 'Ready?' }], max_tokens: 2048, thinking: { type: 'enabled', budget_tokens: 1024 } }
            : { model: group.publicModelId, input: 'Ready?', store: false, max_output_tokens: 2048, reasoning: { mode: 'manual', budget_tokens: 1024 } },
          ...policy('strict', member), accepted: true, fixtures: [nativeFixture(cell, false)],
          upstreamBody: { thinking: { type: 'enabled', budget_tokens: 1024 }, extra_params: { thinking_token_budget: 1024 } } });
      }
      // Unpinned, best effort serves a schema from the member that honours it, not the one ordered ahead of it that ignores it.
      const exactSchema = (row: any, id: string) => bindsControl(operationOf(row, id)?.effectiveBehaviorBindings ?? [], 'output.json-schema')
        .flatMap((binding: any) => binding.parameterBindings).some((parameter: any) => parameter.parameterId === 'control.honoring'
          && domains.get(parameter.parameterDomainId)?.domain.values.join() === 'EXACT');
      const ordered = groups.find((row: any) => row.clientDialectId === messages && singleWireOperation<CompiledGroupOperation>(row).providerDialectId === messages
        && schemaLoss(row, row.deploymentIds[0]) && row.deploymentIds.some((id: string) => exactSchema(row, id)));
      assert.ok(ordered, 'a Messages Group whose first member ignores a JSON schema and a later member honours it');
      const firstExact = deployments.get(ordered.deploymentIds.find((id: string) => exactSchema(ordered, id)));
      const orderedCell = cellOf(ordered, firstExact);
      const cityFormat = { type: 'json_schema', schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false } };
      cases.push({ name: 'a JSON schema on a Group whose first member ignores it best effort', router: { nowMs: Date.UTC(2027, 0, 2) }, cell: orderedCell, operation: 'messages.create',
        input: { model: ordered.publicModelId, messages: [{ role: 'user', content: 'Name a city.' }], max_tokens: 64, output_config: { format: cityFormat } },
        ...policy('best_effort'), accepted: true, fixtures: [nativeFixture(orderedCell, false)],
        checkGateway: ({ upstream, golden }: ReferenceRun) => {
          assert.equal(upstream.length, 1);
          assert.ok(upstream[0]!.url.startsWith(firstExact.providerApiOrigin), 'the first member that honours the schema serves');
          assert.ok(!JSON.stringify(golden.exchanges).includes('json_schema_unhonoured'), 'the honouring member serves with no disclosure');
        } });
      // With both controls stated and only two hosts keyed, the one that honours more of them serves, though the other is ordered ahead of it.
      const honoured = (row: any, id: string) => [exactSchema(row, id), deployments.get(id).native?.messagesWire?.thinkingBudget === undefined];
      const outranked = [
        ['a host that honours only the schema ahead of one that honours neither', [false, false], [true, false]],
        ['a host that honours both ahead of one that honours only the schema', [true, false], [true, true]],
      ].map(([name, less, more]) => {
        const pairIn = (row: any) => {
          const first = row.deploymentIds.findIndex((id: string) => String(honoured(row, id)) === String(less));
          const later = row.deploymentIds.findIndex((id: string, index: number) => index > first && String(honoured(row, id)) === String(more));
          return first < 0 || later < 0 ? undefined : [deployments.get(row.deploymentIds[first]), deployments.get(row.deploymentIds[later])];
        };
        const group = groups.find((row: any) => row.clientDialectId === messages && row.deploymentIds.every((id: string) => deployments.get(id).native?.messagesWire?.thinkingBlock === 'accepted') && pairIn(row));
        assert.ok(group, `a Messages Group with ${name}`);
        return { name, group, pair: pairIn(group)!, keepsBudget: String(more) === 'true,true' };
      });
      for (const { name, group, pair, keepsBudget } of outranked) {
        const [first, better] = pair;
        const cell = cellOf(group, better);
        cases.push({ name: `a JSON schema and a thinking budget reach ${name} best effort`, cell, operation: 'messages.create',
          input: { model: group.publicModelId, messages: [{ role: 'user', content: 'Name a city.' }], max_tokens: 2048,
            thinking: { type: 'enabled', budget_tokens: 1024 }, output_config: { format: cityFormat } },
          ...policy('best_effort'), credentials: fixtureCredentials({ ...source, deployments: [first, better] }, FIXTURE_PROVIDER_KEY),
          accepted: true, calls: 1, fixtures: [nativeFixture(cell, false)],
          checkGateway: ({ upstream, golden }: ReferenceRun) => {
            assert.ok(upstream[0]!.url.startsWith(better.providerApiOrigin), 'the host that honours more of the stated controls serves');
            const answered = JSON.stringify(golden.exchanges);
            assert.ok(!answered.includes('json_schema_unhonoured'), 'the schema is kept');
            assert.equal(answered.includes('thinking_budget_unhonoured'), !keepsBudget, 'only a lost budget is reported');
          } });
      }
      const groupIds = [...new Set([unverified.group, lossy.group, exact.group, native.group, ignoredChoice.group, ignoredParallel.group, ignoredStop.group, ignoredBudget.group, ignoredSchema.group, ordered, ...[...budgetFields, ...outranked].map(({ group }) => group)].map((group: any) => group.groupId))];
      // Every exact member is retiring, so the first still wins only if schema fidelity outranks retirement.
      const retiring = ordered.deploymentIds.filter((id: string) => exactSchema(ordered, id))
        .map((id: string) => ({ ...deployments.get(id), deprecatedAt: '2027-01-16' }));
      return { authority: withDeployments(retainAuthorityClosure(source, groupIds), retiring), cases };
    },
  },
  {
    family: 'emulated-stop', modes: ['embedded', 'gateway-client'],
    test: 'Chat and Messages stop sequences never reach a Responses member, whose answer is cut at the first one',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      // One Responses deployment that a Chat Group and a Messages Group each serve alone.
      const alone = (dialect: string, deploymentId: string) => source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === dialect && singleWireOperation<any>(row).providerDialectId === 'openai.responses' && row.deploymentIds.length === 1 && row.deploymentIds[0] === deploymentId);
      const member = [...deployments.values()].find((deployment: any) => alone('openai.chat-completions', deployment.deploymentId) && alone('anthropic.messages', deployment.deploymentId));
      assert.ok(member, 'a Responses deployment that a Chat and a Messages Group each serve alone');
      const chat = alone('openai.chat-completions', member.deploymentId);
      const messages = alone('anthropic.messages', member.deploymentId);
      const cell = { dialect: 'openai.responses', upstreamModelId: member.upstreamModelId };
      const answer = 'ready </block> later';
      const policy = (fidelity: string) => ({ fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } });
      const unsent = ({ upstream }: ReferenceRun) => {
        assert.equal(upstream.length, 1);
        assert.equal(Object.hasOwn(upstream[0]!.body as object, 'stop'), false, 'the stop sequences are not sent');
      };
      const callers = [
        ['messages', { model: messages.publicModelId, messages: [{ role: 'user', content: 'Answer inside <block></block>.' }], max_tokens: 64, stop_sequences: ['</block>'] }],
        ['chat.completions', { model: chat.publicModelId, messages: [{ role: 'user', content: 'Answer inside <block></block>.' }], max_tokens: 64, stop: ['</block>'] }],
      ] as const;
      return {
        authority: retainAuthorityClosure(source, [chat.groupId, messages.groupId]),
        cases: callers.flatMap(([caller, input]) => ['strict', 'best_effort'].flatMap((fidelity) => [false, true].map((streamed) => ({
          name: `${caller} ${fidelity} ${streamed ? 'stream' : 'create'}`, cell, operation: `${caller}.${streamed ? 'stream' : 'create'}`,
          input, ...policy(fidelity), accepted: true, fixtures: [nativeFixture(cell, streamed, answer)], checkGateway: unsent,
        })))),
      };
    },
  },
  {
    family: 'stored-size', modes: ['embedded', 'gateway-client'],
    test: 'stored Responses use the same post-dispatch record size limit',
    build: ({ authority, cells }) => {
      const cell = cells.find((row: any) => row.name === 'messages' && row.clientDialect === 'openai.responses');
      return {
        authority,
        cases: [[1_498_000, true], [1_499_000, false]].map(([size, accepted]) => ({
          name: String(size), cell, operation: 'responses.create', input: { model: cell.model, store: true, input: { $repeat: 'a', count: size } },
          accepted, calls: 1, fixtures: [nativeFixture(cell, false)], ...(accepted ? {} : { errorStatus: 413 }),
        })),
      };
    },
  },
  {
    family: 'gemini-cache', modes: ['embedded', 'gateway-client'],
    test: 'Gemini serves a null prompt cache retention and refuses or reports a real one',
    build: () => {
      const source = installed();
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === 'openai.responses' && singleWireOperation<any>(row).providerDialectId === 'google.generate-content'
        && singleWireOperation<any>(row).fidelityAdmission.degradationDecisions.some((rule: any) => rule.when.canonicalPath === '$.promptCache'));
      assert.ok(group, 'a reviewed Gemini cache-hint degradation is installed');
      const authority = retainAuthorityClosure(source, [group.groupId]);
      const cell = { dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: authority.deployments[0].upstreamModelId };
      return {
        authority,
        cases: ['strict', 'best_effort'].flatMap((fidelity) => [null, '24h'].map((retention) => ({
          name: `${fidelity} retention ${retention}`, cell, operation: 'responses.create',
          input: { model: group.publicModelId, input: 'Hello', store: false, prompt_cache_retention: retention },
          fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity }, fixtures: [nativeFixture(cell, false)],
          ...(fidelity === 'strict' && retention !== null ? { accepted: false, errorStatus: 422, issuePath: '$.promptCache' } : { accepted: true }),
        }))),
      };
    },
  },
  {
    family: 'explicit-function-choice', modes: ['embedded', 'gateway-client'],
    test: 'Chat admits explicit function choice and replay on a member that cannot select functions automatically',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === 'openai.chat-completions' && singleWireOperation<any>(row).providerDialectId === row.clientDialectId
        && row.deploymentIds.length === 1 && deployments.get(row.deploymentIds[0]).operations
          .some((operation: any) => operation.operationId === singleWireOperation<any>(row).operationId && operation.requiresExplicitToolChoice));
      assert.ok(group, 'a Chat member requiring explicit tool choice');
      const cell = { dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: deployments.get(group.deploymentIds[0]).upstreamModelId };
      const operation = 'chat.completions.create';
      const input = { model: group.publicModelId, messages: [{ role: 'user', content: 'Call lookup.' }], max_completion_tokens: 64 };
      const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }];
      const history = [...input.messages, { role: 'assistant', content: null, tool_calls: [
        { id: 'call_lookup', type: 'function', function: { name: 'lookup', arguments: '{}' } },
      ] }, { role: 'tool', tool_call_id: 'call_lookup', content: 'fixture result' }];
      const translated = source.deploymentGroups.filter((row: any) => row.enabled && row.addressable !== false
        && row.publicModelId === group.publicModelId && row.clientDialectId !== group.clientDialectId
        && row.deploymentIds.length === 1 && row.deploymentIds[0] === group.deploymentIds[0]);
      const groupIds = [group.groupId, ...translated.map((row: any) => row.groupId)];
      assert.deepEqual(new Set(translated.map((row: any) => row.clientDialectId)), new Set(['openai.responses', 'anthropic.messages']));
      const responseInput = { model: group.publicModelId, input: 'Call lookup.', max_output_tokens: 64,
        tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }] };
      const messageInput = { model: group.publicModelId, messages: input.messages, max_tokens: 64,
        tools: [{ name: 'lookup', input_schema: { type: 'object', properties: {} } }] };
      const named = { type: 'function', function: { name: 'lookup' } };
      return {
        authority: retainAuthorityClosure(source, groupIds),
        cases: [
          ...['strict', 'best_effort'].flatMap((fidelity) => [undefined, 'auto'].map((choice) => ({
            name: `automatic choice ${choice ?? 'omitted'} at ${fidelity}`, cell, operation,
            input: { ...input, tools, ...(choice === undefined ? {} : { tool_choice: choice }) },
            fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity }, fixtures: [], accepted: false, calls: 0,
          }))),
          ...['required', { type: 'function', function: { name: 'lookup' } }].map((choice) => ({
            name: typeof choice === 'string' ? 'required function' : 'named function', cell, operation,
            input: { ...input, tools, tool_choice: choice }, fixtures: [nativeToolFixture(cell, false)],
            accepted: true, calls: 1, upstreamBody: { tool_choice: choice },
          })),
          { name: 'answer after a tool', cell, operation, input: { ...input, tools, messages: history, tool_choice: 'none' },
            fixtures: [nativeFixture(cell, false)], accepted: true, calls: 1, upstreamBody: { tool_choice: 'none' } },
          { name: 'a function-only target cannot silently omit cached search', cell, operation: 'responses.create',
            input: { ...responseInput, tools: [{ type: 'web_search', external_web_access: false }] },
            fidelity: 'best_effort', nativeHeaders: { 'x-tokedex-fidelity-policy': 'best_effort' },
            fixtures: [], accepted: false, calls: 0, errorStatus: 422, messagePath: 'Choose a compatible model' },
          { name: 'Responses automatic subset', cell, operation: 'responses.create',
            input: { ...responseInput, tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', name: 'lookup' }] } },
            fixtures: [], accepted: false, calls: 0 },
          { name: 'Responses named function', cell, operation: 'responses.create',
            input: { ...responseInput, tool_choice: { type: 'function', name: 'lookup' } }, fixtures: [nativeToolFixture(cell, false)],
            accepted: true, calls: 1, upstreamBody: { tool_choice: named } },
          { name: 'Messages automatic choice', cell, operation: 'messages.create', input: messageInput, fixtures: [], accepted: false, calls: 0 },
          { name: 'Messages required function', cell, operation: 'messages.create', input: { ...messageInput, tool_choice: { type: 'any' } },
            fixtures: [nativeToolFixture(cell, false)], accepted: true, calls: 1, upstreamBody: { tool_choice: 'required' } },
          { name: 'text without tools', cell, operation, input, fixtures: [nativeFixture(cell, false)], accepted: true, calls: 1 },
        ],
      };
    },
  },
  {
    family: 'named-custom-choice', modes: ['embedded', 'gateway-client'],
    test: 'a named custom tool choice sent as a function reaches only a member that honours a named function',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const capabilities = new Map<string, string>(installedCatalogue().registries.behaviorContract.behaviorContracts.map((row: any) => [row.behaviorContractId, row.capabilityId]));
      const members = (group: any, honours: boolean): any[] => group.deploymentIds.map((id: string) => deployments.get(id)).filter((member: any) => {
        const operation = member.operations.find((row: any) => row.operationId === singleWireOperation<CompiledGroupOperation>(group).operationId);
        const bound = new Set(operation.effectiveBehaviorBindings.map((binding: any) => capabilities.get(binding.behaviorContractId)));
        return bound.has('tools.custom-roundtrip') && bound.has('tools.named-function-choice') === honours && operation.fidelityAdmission.degradationDecisions
          .some((decision: any) => decision.clientDialectId === group.clientDialectId && decision.when.semanticFeatureId === 'operational.custom-tool');
      });
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false && row.clientDialectId === 'openai.chat-completions'
        && singleWireOperation<CompiledGroupOperation>(row).providerDialectId === row.clientDialectId && members(row, true).length > 0 && members(row, false).length > 0);
      assert.ok(group, 'a Chat Group whose members carry custom tools, one of them without a verified named choice');
      const [honouring] = members(group, true);
      const [other] = members(group, false);
      const authority = retainAuthorityClosure(source, [group.groupId]);
      const named = (member: any, name: string) => ({
        name, cell: { dialect: singleWireOperation<CompiledGroupOperation>(group).providerDialectId, upstreamModelId: member.upstreamModelId }, operation: 'chat.completions.create',
        input: { model: group.publicModelId, messages: [{ role: 'user', content: 'Call lookup.' }], tools: [{ type: 'custom', custom: { name: 'lookup' } }],
          tool_choice: { type: 'custom', custom: { name: 'lookup' } } },
        fidelity: 'best_effort', providers: [member.providerId], nativeHeaders: { 'x-tokedex-provider': member.providerId, 'x-tokedex-fidelity-policy': 'best_effort' },
      });
      const sent = named(honouring, 'the member that honours it');
      return {
        authority, credentials: fixtureCredentials({ ...authority, deployments: [honouring, other] }, 'obvious-named-choice-fixture'),
        cases: [
          { ...sent, fixtures: [nativeToolFixture(sent.cell, false, JSON.stringify({ input: 'text' }))], accepted: true, calls: 1,
            upstreamBody: { tool_choice: { type: 'function', function: { name: 'lookup' } } } },
          { ...named(other, 'the member that does not'), fixtures: [], accepted: false, calls: 0 },
        ],
      };
    },
  },
  {
    // An embedded SDK refuses the stripped operation before routing.
    family: 'member-custom-tool-approval', modes: ['gateway-client'],
    test: 'a custom tool sent as a function reaches only a member approved to send it so',
    build: () => {
      const source = installed('anthropic.messages');
      const deployments = deploymentsOf(source);
      const approves = (member: any, group: any): boolean => member.operations.some((operation: any) => operation.operationId === singleWireOperation<CompiledGroupOperation>(group).operationId
        && operation.fidelityAdmission.degradationDecisions.some((decision: any) => decision.clientDialectId === group.clientDialectId && decision.when.semanticFeatureId === 'operational.custom-tool'));
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false && row.clientDialectId === 'openai.chat-completions'
        && singleWireOperation<CompiledGroupOperation>(row).providerDialectId === 'anthropic.messages' && row.capabilities.includes('tools.custom-roundtrip')
        && row.deploymentIds.length > 1 && new Set(row.deploymentIds.map((id: string) => deployments.get(id).providerId)).size === row.deploymentIds.length
        && row.deploymentIds.every((id: string) => approves(deployments.get(id), row)));
      assert.ok(group, 'a Chat Group on Messages whose members, on separate providers, all send custom tools as functions under approval');
      const [unapproved, approved] = group.deploymentIds.map((id: string) => deployments.get(id));
      const stripped = { ...unapproved, operations: unapproved.operations.map((operation: any) => ({ ...operation, fidelityAdmission: { ...operation.fidelityAdmission,
        degradationDecisions: operation.fidelityAdmission.degradationDecisions.filter((decision: any) => decision.when.semanticFeatureId !== 'operational.custom-tool') } })) };
      const authority = retainAuthorityClosure(withDeployments(source, [stripped]), [group.groupId]);
      const call = (member: any, name: string) => ({
        name, cell: { dialect: 'anthropic.messages', upstreamModelId: member.upstreamModelId }, operation: 'chat.completions.create',
        input: { model: group.publicModelId, messages: [{ role: 'user', content: 'Call lookup.' }], tools: [{ type: 'custom', custom: { name: 'lookup' } }] },
        fidelity: 'best_effort', providers: [member.providerId], nativeHeaders: { 'x-tokedex-provider': member.providerId, 'x-tokedex-fidelity-policy': 'best_effort' },
      });
      const sent = call(approved, 'the member approved to send it as a function');
      return {
        authority, credentials: fixtureCredentials(authority, 'obvious-custom-approval-fixture'),
        cases: [
          { ...sent, fixtures: [nativeToolFixture(sent.cell, false, JSON.stringify({ input: 'text' }))], accepted: true, calls: 1 },
          { ...call(unapproved, 'a member without that approval'), fixtures: [], accepted: false, calls: 0 },
        ],
      };
    },
  },
  {
    family: 'custom-tool-follow-up', modes: ['embedded', 'gateway-client'],
    test: 'a follow-up turn carries custom tool history to a member that sends it as a function',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const groups = ([['Messages', 'anthropic.messages.conversation'], ['Google', 'google.generate-content'], ['xAI', 'xai.responses.conversation'], ['Cohere', 'cohere.chat']] as const).map(([wire, domain]) => {
        const group = source.deploymentGroups.find((row: any) => {
          const operation = singleWireOperation<CompiledGroupOperation>(row);
          return row.enabled && row.addressable !== false && row.clientDialectId === 'openai.responses' && row.deploymentIds.length === 1
            && [operation.continuationDomainId, operation.providerDialectId].includes(domain) && row.capabilities.includes('tools.custom-roundtrip')
            && operation.fidelityAdmission.degradationDecisions.some((decision: any) => decision.clientDialectId === row.clientDialectId && decision.when.semanticFeatureId === 'operational.custom-tool');
        });
        assert.ok(group, `a Responses Group on ${wire} with one member that sends custom tools as functions`);
        return { wire, group, member: deployments.get(group.deploymentIds[0]) };
      });
      const authority = retainAuthorityClosure(source, groups.map(({ group }) => group.groupId));
      const input = [{ role: 'user', content: 'Call lookup.' }, { type: 'custom_tool_call', id: 'ctc_fixture', call_id: 'call_fixture', name: 'lookup', input: 'text' },
        { type: 'custom_tool_call_output', call_id: 'call_fixture', output: 'found' }, { role: 'user', content: 'Call it again.' }];
      return {
        authority, credentials: fixtureCredentials(authority, 'obvious-custom-follow-up-fixture'),
        cases: groups.flatMap(({ wire, group, member }) => [...(wire === 'Cohere' ? [] : ['declared', 'no longer declared']), ...(wire === 'Cohere' || wire === 'Google' ? ['in instructions'] : [])].flatMap((tool) => (['best_effort', 'strict'] as const).map((fidelity) => {
          const cell = { dialect: singleWireOperation<CompiledGroupOperation>(group).providerDialectId, upstreamModelId: member.upstreamModelId };
          const accepted = fidelity === 'best_effort';
          return {
            name: `${wire}: ${tool === 'in instructions' ? 'history' : 'tool'} ${tool} ${fidelity}`, cell, operation: 'responses.create', fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity },
            input: { model: group.publicModelId, ...(tool === 'in instructions' ? { input: input.slice(3), instructions: input.slice(1, 3) } : { input }), ...(tool === 'declared' ? { tools: [{ type: 'custom', name: 'lookup' }] } : {}) },
            accepted, calls: accepted ? 1 : 0, fixtures: accepted ? [nativeFixture(cell, false)] : [],
          };
        }))),
      };
    },
  },
  {
    family: 'declared-tool-limit', modes: ['embedded', 'gateway-client'],
    test: 'Chat routes the complete tool list to a member that accepts its size',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const operation = (member: any) => member.operations.find((op: any) => op.operationId === 'chat.completions');
      const acceptsFunctions = (member: any) => operation(member)?.effectiveBehaviorBindings.some((b: any) => b.behaviorContractId === 'behavior.openai.chat-completions.function-roundtrip.v1');
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === 'openai.chat-completions' && row.deploymentIds.some((id: string) => operation(deployments.get(id))?.maxToolDefinitions === 1));
      assert.ok(group, 'a reviewed one-function deployment serves Chat');
      const members = group.deploymentIds.map((id: string) => deployments.get(id));
      const index = members.findIndex((member: any) => acceptsFunctions(member) && operation(member).maxToolDefinitions === 1);
      assert.ok(index >= 0);
      const limited = members[index];
      const alternate = members.slice(index + 1).find((member: any) => acceptsFunctions(member) && operation(member).maxToolDefinitions === undefined);
      assert.ok(alternate, 'a later member accepts both functions');
      const responses = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.publicModelId === group.publicModelId && row.clientDialectId === 'openai.responses' && row.deploymentIds.includes(limited.deploymentId));
      assert.ok(responses, 'the limited member serves the same model on Responses');
      const authority = retainAuthorityClosure(source, [group.groupId, responses.groupId]);
      const credentials = fixtureCredentials({ ...authority, deployments: [limited, alternate] }, 'obvious-tool-limit-fixture');
      const cell = { dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: limited.upstreamModelId };
      const input = (names: string[]) => ({ model: group.publicModelId, messages: [{ role: 'user', content: 'Call lookup.' }],
        tools: names.map((name) => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } })) });
      const names = ['lookup', 'lookup_again'];
      return {
        authority, credentials,
        cases: [
          ...[[limited, names.slice(0, 1)], [alternate, names]].map(([member, selected]) => ({
            name: selected.length === 1 ? 'one function on the limited member' : 'two functions on the alternate member',
            cell, operation: 'chat.completions.create', input: input(selected), fixtures: [nativeFixture(cell, false)], accepted: true, calls: 1,
            checkGateway: ({ upstream }: ReferenceRun) => {
              const body = upstream[0]!.body as { model: string; tools: { function: { name: string } }[] };
              assert.equal(body.model, member.wireModelId ?? member.upstreamModelId);
              assert.deepEqual(body.tools.map((tool) => tool.function.name), selected);
            },
          })),
          ...['strict', 'best_effort'].map((fidelity) => ({
            name: `two functions on the limited member at ${fidelity}`, cell, operation: 'chat.completions.create', input: input(names),
            fidelity, providers: [limited.providerId], nativeHeaders: { 'x-tokedex-provider': limited.providerId, 'x-tokedex-fidelity-policy': fidelity },
            fixtures: [], calls: 0, accepted: false,
          })),
          {
            name: 'one function and a closed web search on the limited member', cell, operation: 'responses.create',
            input: { model: group.publicModelId, input: 'Call lookup.', tools: [
              { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }, { type: 'web_search', external_web_access: false }] },
            fidelity: 'best_effort', providers: [limited.providerId],
            nativeHeaders: { 'x-tokedex-provider': limited.providerId, 'x-tokedex-fidelity-policy': 'best_effort' },
            fixtures: [], accepted: false, calls: 0, errorStatus: 422, messagePath: 'Choose a compatible model',
          },
        ],
      };
    },
  },
  {
    family: 'tool-reasoning-replay', modes: ['embedded', 'gateway-client'],
    test: 'Chat omits blank reasoning beside a tool call only on a deployment that binds it',
    build: () => {
      const source = installed();
      const deployment = source.deployments.find((row: any) => row.operations.some((op: any) =>
        op.effectiveBehaviorBindings.some((binding: any) => binding.behaviorContractId === 'behavior.chat.omit-blank-tool-reasoning.v1')));
      assert.ok(deployment, 'a reviewed Chat member omits blank tool-call reasoning');
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === 'openai.chat-completions' && row.deploymentIds.includes(deployment.deploymentId));
      assert.ok(group, 'the bound member serves a public Chat group');
      const isolated = servingAlone(source, group, deployment.deploymentId);
      const cell = { dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: deployment.upstreamModelId };
      const call = { id: 'lookup123', type: 'function', function: { name: 'lookup', arguments: '{}' } };
      return {
        authority: retainAuthorityClosure(withGroups(source, [isolated]), [isolated.groupId]),
        cases: ([['blank', ' \t'], ['nonblank', ' keep spacing ']] as const).map(([name, reasoning]) => ({
          name, cell, operation: 'chat.completions.create',
          input: { model: group.publicModelId, messages: [{ role: 'user', content: 'Look it up.' },
            { role: 'assistant', content: null, reasoning_content: reasoning, tool_calls: [call] },
            { role: 'tool', tool_call_id: call.id, content: 'result' }] },
          fixtures: [nativeFixture(cell, false)], accepted: true, calls: 1,
          checkGateway: ({ upstream }: ReferenceRun) => {
            const { messages } = upstream[0]!.body as { messages: Record<string, unknown>[] };
            const expected = { role: 'assistant', content: null, tool_calls: [call], ...(name === 'blank' ? {} : { reasoning_content: reasoning }) };
            assert.deepEqual(messages.slice(-2), [expected, { role: 'tool', tool_call_id: call.id, content: 'result' }]);
          },
        })),
      };
    },
  },
  {
    family: 'function-strict-default', modes: ['embedded', 'gateway-client'],
    test: 'Chat preserves explicit function strictness on a host requiring a default',
    build: () => {
      const source = installed();
      const deployment = source.deployments.find((row: any) => row.operations.some((op: any) =>
        op.effectiveBehaviorBindings.some((binding: any) => binding.behaviorContractId === 'behavior.chat.explicit-function-strict-default.v1')));
      assert.ok(deployment, 'an installed deployment binds the explicit default');
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === 'openai.chat-completions' && row.deploymentIds.includes(deployment.deploymentId));
      assert.ok(group, 'the deployment serves a public Chat group');
      const isolated = servingAlone(source, group, deployment.deploymentId);
      const cell = { dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: deployment.upstreamModelId };
      const parameters = { type: 'object', properties: {}, additionalProperties: false };
      return {
        authority: retainAuthorityClosure(withGroups(source, [isolated]), [isolated.groupId]),
        cases: [{
          name: 'mixed-tool-defaults', cell, operation: 'chat.completions.create',
          input: { model: group.publicModelId, messages: [{ role: 'user', content: 'Hello' }],
            tools: [{ name: 'ordinary' }, { name: 'enforced', strict: true }, { name: 'loose', strict: false }].map((tool) => ({ type: 'function', function: { ...tool, parameters } })) },
          fixtures: [nativeFixture(cell, false)], accepted: true, calls: 1,
          checkGateway: ({ upstream }: ReferenceRun) => {
            const body = upstream[0]!.body as { tools: { function: { strict?: boolean } }[] };
            assert.deepEqual(body.tools.map((tool) => tool.function.strict), [false, true, false]);
          },
        }],
      };
    },
  },
  ...(['deepinfra', 'digitalocean', 'togetherai'] as const).map((provider): DifferentialFamily => ({
    family: `chat-cache-key-${provider}`, modes: ['embedded', 'gateway-client'],
    test: 'Chat callers send an owner-scoped cache key in the provider body',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === 'openai.chat-completions' && singleWireOperation<any>(row).providerDialectId === 'openai.chat-completions'
        && row.deploymentIds.some((id: string) => deployments.get(id)?.providerId === provider));
      assert.ok(group, `installed Chat group on ${provider}`);
      const deploymentId = group.deploymentIds.find((id: string) => deployments.get(id)?.providerId === provider);
      const isolated = servingAlone(source, group, deploymentId);
      const cell = { dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: deployments.get(deploymentId).upstreamModelId };
      const key = 'fixture-session';
      return {
        authority: retainAuthorityClosure(withGroups(source, [isolated]), [isolated.groupId]),
        cases: [false, true].map((streamed) => ({
          name: streamed ? 'stream' : 'create', cell, operation: `chat.completions.${streamed ? 'stream' : 'create'}`,
          input: { model: group.publicModelId, messages: [{ role: 'user', content: 'Hello' }], prompt_cache_key: key },
          fidelity: 'strict', nativeHeaders: { 'x-tokedex-fidelity-policy': 'strict' },
          fixtures: [nativeFixture(cell, streamed)], accepted: true, calls: 1,
          checkGateway: async ({ upstream }: ReferenceRun) => {
            const body = upstream[0]!.body as Record<string, unknown>;
            assert.equal(body.prompt_cache_key, await promptCacheAffinity(provider, String(body.model), PARITY_OWNER_KEY, key));
          },
        })),
      };
    },
  })),
  ...(['fireworks', 'xai'] as const).map((provider): DifferentialFamily => ({
    family: `cache-affinity-${provider}`, modes: ['embedded', 'gateway-client'],
    test: 'Responses cache affinity matches the gateway on reviewed header and body carriers',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const header = provider === 'fireworks' ? 'x-session-affinity' : undefined;
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false && row.clientDialectId === 'openai.responses'
        && row.deploymentIds.some((id: string) => deployments.get(id)?.providerId === provider)
        && singleWireOperation<any>(row).fidelityAdmission.degradationDecisions.some((rule: any) => rule.when.canonicalPath === '$.promptCache'));
      assert.ok(group, `installed Responses group with reviewed ${provider} cache affinity`);
      const deploymentId = group.deploymentIds.find((id: string) => deployments.get(id)?.providerId === provider);
      const deployment = deployments.get(deploymentId);
      const isolated = servingAlone(source, group, deploymentId);
      const cell = { dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: deployment.upstreamModelId };
      const variants: { streamed?: boolean; fidelity?: string; retention?: string; key?: string | null; maxTokens?: number }[] = [
        {}, { streamed: true }, { retention: '24h' }, { retention: '24h', fidelity: 'best_effort' },
        { key: null }, { key: null, fidelity: 'best_effort' },
        ...(provider === 'xai' ? [{ maxTokens: 256, fidelity: 'best_effort' }] : []),
      ];
      return {
        authority: retainAuthorityClosure(withGroups(source, [isolated]), [isolated.groupId]),
        cases: variants.map(({ streamed = false, fidelity = 'strict', retention, key = '会話 fixture', maxTokens }) => {
          const accepted = fidelity === 'best_effort' || !retention;
          return {
            name: `${streamed ? 'stream' : 'create'} ${fidelity}${retention ? ` retention ${retention}` : ''} key ${key === null ? 'null' : 'set'}${maxTokens ? ` max ${maxTokens}` : ''}`,
            cell, operation: `responses.${streamed ? 'stream' : 'create'}`, fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity },
            input: { model: group.publicModelId, input: 'Hello', prompt_cache_key: key, ...(retention ? { prompt_cache_retention: retention } : {}),
              ...(maxTokens ? { max_output_tokens: maxTokens, store: false } : {}) },
            fixtures: [nativeFixture(cell, streamed)], accepted, calls: accepted ? 1 : 0,
            ...(accepted ? {} : { errorStatus: 422, issuePath: '$.promptCache' }),
            // The digest carries the caller's key under this principal's scope, on the provider's reviewed carrier only.
            checkGateway: async ({ upstream }: ReferenceRun) => {
              if (!accepted) return;
              const request = upstream[0]!;
              const body = request.body as Record<string, unknown>;
              const headers = request.headers instanceof Headers ? Object.fromEntries(request.headers) : request.headers;
              const digest = header ? headers[header] : body.prompt_cache_key;
              if (key === null) assert.equal(digest, undefined);
              else assert.equal(digest, await promptCacheAffinity(provider, String(body.model), PARITY_OWNER_KEY, key));
              assert.deepEqual(Object.keys(body).filter((name) => name.startsWith('prompt_cache')), header || key === null ? [] : ['prompt_cache_key']);
            },
          };
        }),
      };
    },
  })),
  {
    family: 'messages-policy', modes: ['embedded', 'gateway-client'],
    test: 'Messages deployments preserve native policy and keep translated instructions in history order',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const messages = 'anthropic.messages';
      const history = [
        { role: 'user', content: 'First' }, { role: 'assistant', content: 'Acknowledged' },
        { role: 'system', content: 'Keep it brief.' }, { role: 'user', content: 'Continue' },
      ];
      const toolHistory = [
        history[0], { role: 'assistant', content: [{ type: 'tool_use', id: 'lookup-1', name: 'lookup', input: {} }] }, history[2],
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'lookup-1', content: 'ok' }, { type: 'text', text: 'Continue' }] },
      ];
      const permitsHoist = (group: any) => singleWireOperation<any>(group).fidelityAdmission.degradationDecisions
        .some((rule: any) => rule.resultContract.reportCode === 'provider.degradation.anthropic.non_leading_instruction_hoisted');
      // The Anthropic API's deployment of a Group, served alone: a Group may also span other Claude hosts.
      const anthropicMember = (row: any) => row.deploymentIds.map((id: string) => deployments.get(id)).find((deployment: any) => deployment?.providerId === 'anthropic');
      const direct = (dialect: string, capability: (wire: any) => boolean, groupPolicy: (group: any) => boolean) => {
        const group = source.deploymentGroups.find((row: any) => {
          const deployment = anthropicMember(row);
          return row.enabled && row.addressable !== false && row.clientDialectId === dialect
            && singleWireOperation<any>(row).providerDialectId === messages && deployment !== undefined
            && row.canonicalModelId === deployment.modelId && deployment.limits.maxOutputTokens >= 8192
            && capability(deployment.native?.messagesWire) && groupPolicy(row);
        });
        assert.ok(group, `reviewed Anthropic Group with the required instruction and thinking contract for ${dialect}`);
        return servingAlone(source, group, anthropicMember(group).deploymentId);
      };
      const preserved = direct(messages, (wire) => wire?.midConversationSystem === 'accepted',
        (group) => singleWireOperation<any>(group).fidelityAdmission.requestModes.includes('strict'));
      const manual = direct(messages, (wire) => wire?.midConversationSystem === 'absent' && wire.adaptiveThinking === 'absent'
        && wire.thinkingBlock === 'accepted' && wire.outputEffort === 'absent', permitsHoist);
      const translated = direct('openai.responses', (wire) => wire?.midConversationSystem === 'accepted', permitsHoist);
      const chat = direct('openai.chat-completions', (wire) => wire?.midConversationSystem === 'accepted', permitsHoist);
      const rows: [string, any, string, Record<string, unknown>, boolean][] = [
        ['effective strict policy preserves plain Messages', preserved, 'strict', { messages: history.slice(0, 1) }, true],
        ['native instruction stays in history', preserved, 'strict', { messages: history }, true],
        ['manual deployment refuses a mid-conversation instruction', manual, 'strict', { messages: history }, false],
        ['manual deployment keeps tool results first and budgets adaptive thinking', manual, 'best_effort', { messages: toolHistory, thinking: { type: 'adaptive' } }, true],
        ['manual deployment replaces effort alone', manual, 'best_effort', { messages: history.slice(0, 1), output_config: { effort: 'low' } }, true],
        ['Responses refuses a strict rewrite', translated, 'strict', { input: history }, false],
        ['Responses places a later instruction next to the user turn', translated, 'best_effort', { input: history }, true],
        ['Responses keeps the stable user cache marker before a folded instruction', translated, 'best_effort',
          { input: [history[0], history[2], history[1], history[3]] }, true],
        ['Chat refuses a strict rewrite', chat, 'strict', { messages: history }, false],
        ['Chat places a later instruction next to the user turn', chat, 'best_effort', { messages: history }, true],
      ];
      return {
        authority: retainAuthorityClosure(withGroups(source, [preserved, manual, translated, chat]), [...new Set([preserved, manual, translated, chat].map((group: any) => group.groupId))]),
        cases: rows.map(([name, group, fidelity, body, accepted]) => {
          const client = group.clientDialectId;
          const resource = client === messages ? 'messages' : client === 'openai.responses' ? 'responses' : 'chat.completions';
          const maximum = resource === 'messages' ? 'max_tokens' : resource === 'responses' ? 'max_output_tokens' : 'max_completion_tokens';
          const deployment = deployments.get(group.deploymentIds[0]);
          return {
            name, cell: { dialect: messages }, operation: `${resource}.create`, fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity },
            input: { model: group.publicModelId, [maximum]: 8192, ...(resource === 'responses' ? { store: false } : {}), ...body },
            accepted, calls: Number(accepted),
            fixtures: accepted ? [nativeFixture({ dialect: messages, upstreamModelId: deployment.upstreamModelId }, false)] : [],
          };
        }),
      };
    },
  },
  {
    // The catalogue approves this rewrite wherever a provider needs it, so the case takes the approval out of one
    // deployment. The embedded Rust SDK refuses a deployment that differs from its own before it reads the request.
    family: 'unreviewed-instruction-rewrite', modes: ['embedded', 'gateway-client'],
    test: 'a deployment not approved to move a later instruction refuses it before any dispatch',
    build: () => {
      const source = installed();
      const client = 'openai.chat-completions';
      const isHoist = (rule: any) => rule.clientDialectId === client && rule.resultContract.reportCode === 'provider.degradation.anthropic.non_leading_instruction_hoisted';
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false && row.clientDialectId === client && row.deploymentIds.length === 1
        && singleWireOperation<any>(row).providerDialectId === 'anthropic.messages' && singleWireOperation<any>(row).fidelityAdmission.degradationDecisions.some(isHoist));
      assert.ok(group, 'a Chat Group on one Messages deployment approved to move a later instruction');
      const strip = (row: any) => ({ ...row, operations: row.operations.map((operation: any) => ({ ...operation, fidelityAdmission: { ...operation.fidelityAdmission,
        degradationDecisions: operation.fidelityAdmission.degradationDecisions.filter((rule: any) => !isHoist(rule)) } })) });
      return {
        authority: retainAuthorityClosure(withGroups(withDeployments(source, [strip(deploymentsOf(source).get(group.deploymentIds[0]))]), [strip(group)]), [group.groupId]),
        cases: [{
          name: 'Chat refuses an unreviewed instruction rewrite', cell: { dialect: 'anthropic.messages' }, operation: 'chat.completions.create',
          fidelity: 'best_effort', nativeHeaders: { 'x-tokedex-fidelity-policy': 'best_effort' }, accepted: false, calls: 0, fixtures: [],
          input: { model: group.publicModelId, max_completion_tokens: 8192, messages: [
            { role: 'user', content: 'First' }, { role: 'assistant', content: 'Acknowledged' },
            { role: 'system', content: 'Keep it brief.' }, { role: 'user', content: 'Continue' },
          ] },
        }],
      };
    },
  },
  {
    family: 'chat-system-placement', modes: ['embedded', 'gateway-client'],
    test: 'a Chat model whose template takes system messages only at the start gets one leading system message, and a later instruction in the user turn, reported',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const chat = 'openai.chat-completions';
      const code = 'provider.degradation.openai.non_leading_instruction_hoisted';
      const hoists = (operation: any) => operation.fidelityAdmission.degradationDecisions
        .some((decision: any) => decision.resultContract.reportCode === code);
      const groupsOf = (dialect: string) => source.deploymentGroups.filter((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === dialect && singleWireOperation<any>(row).providerDialectId === chat && hoists(singleWireOperation<any>(row)));
      const dialects = ['anthropic.messages', 'openai.responses', chat];
      const leadingOnly = (operation: any) => operation.effectiveBehaviorBindings
        .some((binding: any) => binding.behaviorContractId === 'behavior.chat.leading-system-message.v1');
      // One such member that a Messages, a Responses and a Chat Group each serve.
      const member = [...deployments.values()].find((deployment: any) => deployment.operations.some((operation: any) => leadingOnly(operation) && hoists(operation))
        && dialects.every((dialect) => groupsOf(dialect).some((row: any) => row.deploymentIds.includes(deployment.deploymentId))));
      assert.ok(member, 'a reviewed Chat member that moves a later instruction into the user turn, served to every client dialect');
      const [messages, responses, completions] = dialects.map((dialect) => {
        const group = groupsOf(dialect).find((row: any) => row.deploymentIds.includes(member.deploymentId));
        return servingAlone(source, group, member.deploymentId);
      });
      const cell = { dialect: chat, upstreamModelId: member.upstreamModelId };
      const policy = (fidelity?: string) => fidelity === undefined ? {} : { fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } };
      // Claude Code's captured shape: a system block list, and a system message mid-conversation, with no fidelity policy.
      const claudeCode = { model: messages.publicModelId, max_tokens: 1024,
        system: [{ type: 'text', text: 'You are a coding agent.' }, { type: 'text', text: 'Work in the repository.', cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: 'First' }, { role: 'assistant', content: 'Acknowledged' },
          { role: 'system', content: 'Keep it brief.' }, { role: 'user', content: 'Continue' }] };
      // Codex's shape: instructions, then developer items before the first user turn.
      const developer = (text: string) => ({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] });
      const codex = (later: boolean) => ({ model: responses.publicModelId, max_output_tokens: 1024, store: false, instructions: 'You are a coding agent.',
        input: [developer('Sandbox: read-only.'), developer('Approvals: never.'), { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'First' }] },
          ...(later ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Acknowledged' }] }, developer('Model switched.'),
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue' }] }] : [])] });
      const completionsInput = { model: completions.publicModelId, max_completion_tokens: 1024,
        messages: [{ role: 'system', content: 'You are a coding agent.' }, { role: 'user', content: 'First' }, { role: 'assistant', content: 'Acknowledged' },
          { role: 'system', content: 'Keep it brief.' }, { role: 'user', content: 'Continue' }] };
      // One leading system message, and the later instruction at the start of the next user turn.
      const placed = (instruction?: string) => ({ golden, upstream }: ReferenceRun) => {
        const sent = (upstream[0]!.body as any).messages;
        assert.deepEqual(sent.map((message: any) => message.role), instruction === undefined ? ['system', 'user'] : ['system', 'user', 'assistant', 'user']);
        if (instruction !== undefined) {
          const turn = JSON.stringify(sent.at(-1).content);
          assert.ok(turn.includes(instruction) && turn.indexOf(instruction) < turn.indexOf('Continue'), turn);
        }
        const report = (golden.exchanges[0] as any).response.headers['x-tokedex-fidelity-v1'];
        const codes = report === undefined ? [] : JSON.parse(report).degradations.map((item: any) => item.code);
        assert.equal(codes.includes(code), instruction !== undefined);
      };
      return {
        authority: retainAuthorityClosure(withGroups(source, [messages, responses, completions]), [messages.groupId, responses.groupId, completions.groupId]),
        cases: [
          { name: 'Claude Code with no policy', cell, operation: 'messages.create', input: claudeCode, ...policy(),
            accepted: true, fixtures: [nativeFixture(cell, false)], checkGateway: placed('Keep it brief.') },
          { name: 'Claude Code with no policy streamed', cell, operation: 'messages.stream', input: claudeCode, ...policy(),
            accepted: true, fixtures: [nativeFixture(cell, true)] },
          { name: 'Claude Code under strict', cell, operation: 'messages.create', input: { ...claudeCode, system: 'You are a coding agent.' }, ...policy('strict'),
            accepted: false, calls: 0, fixtures: [], errorStatus: 422, issuePath: '$.input' },
          { name: 'Codex leading instructions under strict', cell, operation: 'responses.create', input: codex(false), ...policy('strict'),
            accepted: true, fixtures: [nativeFixture(cell, false)], checkGateway: placed() },
          { name: 'Codex later instruction at best effort', cell, operation: 'responses.create', input: codex(true), ...policy('best_effort'),
            accepted: true, fixtures: [nativeFixture(cell, false)], checkGateway: placed('Model switched.') },
          { name: 'Chat later system message with no policy', cell, operation: 'chat.completions.create', input: completionsInput, ...policy(),
            accepted: true, fixtures: [nativeFixture(cell, false)], checkGateway: placed('Keep it brief.') },
        ],
      };
    },
  },
  {
    family: 'messages-output-effort', modes: ['embedded', 'gateway-client'],
    test: 'Messages output effort beside a manual thinking budget reaches only a same-protocol Group inside its effort domain',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const { registries } = installedCatalogue();
      const contracts = new Map<string, any>(registries.behaviorContract.behaviorContracts.map((row: any) => [row.behaviorContractId, row]));
      const domains = new Map<string, any>(registries.behaviorContract.parameterDomains.map((row: any) => [row.parameterDomainId, row]));
      const messages = 'anthropic.messages';
      const efforts = (group: any): string[][] => singleWireOperation<any>(group).effectiveBehaviorBindings
        .filter((binding: any) => contracts.get(binding.behaviorContractId)?.capabilityId === 'reasoning.control')
        .flatMap((binding: any) => binding.parameterBindings.filter((parameter: any) => parameter.parameterId === 'reasoning.effort'))
        .map((parameter: any) => domains.get(parameter.parameterDomainId)?.domain.values ?? []);
      const admits = (group: any, effort: string) => efforts(group).length > 0 && efforts(group).every((values) => values.includes(effort));
      const budgeted = (group: any) => singleWireOperation<any>(group).effectiveBehaviorBindings
        .some((binding: any) => binding.parameterBindings.some((parameter: any) => parameter.parameterId === 'reasoning.thinking-budget-tokens'));
      const anthropicMember = (row: any) => row.deploymentIds.map((id: string) => deployments.get(id)).find((deployment: any) => deployment?.providerId === 'anthropic');
      // Both Groups take a manual budget and a medium effort, so only the output effort's carrier decides.
      const candidates = source.deploymentGroups.filter((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === messages && budgeted(row) && admits(row, 'medium'));
      const native = candidates.find((row: any) => {
        const wire = anthropicMember(row)?.native?.messagesWire;
        return singleWireOperation<any>(row).providerDialectId === messages && wire?.outputEffort === 'accepted' && wire.thinkingBlock === 'accepted'
          && anthropicMember(row).limits.maxOutputTokens >= 8192 && !admits(row, 'xhigh');
      });
      assert.ok(native, 'a reviewed same-protocol Anthropic Group with a thinking budget and medium but not xhigh effort');
      const translated = candidates.find((row: any) => singleWireOperation<any>(row).providerDialectId !== messages);
      assert.ok(translated, 'a reviewed translated Messages Group with a thinking budget and medium effort');
      const member = anthropicMember(native);
      const preserved = servingAlone(source, native, member.deploymentId);
      const cell = { dialect: messages, upstreamModelId: member.upstreamModelId };
      const controls = (effort: string) => ({ thinking: { type: 'enabled', budget_tokens: 4096 }, output_config: { effort } });
      const input = (group: any, effort: string) => ({ model: group.publicModelId, messages: [{ role: 'user', content: 'Ready?' }], max_tokens: 8192, ...controls(effort) });
      return {
        authority: retainAuthorityClosure(withGroups(source, [preserved]), [preserved.groupId, translated.groupId]),
        cases: [
          ...[false, true].map((streamed) => ({
            name: `manual budget with effort ${streamed ? 'stream' : 'create'}`, cell, operation: `messages.${streamed ? 'stream' : 'create'}`,
            input: input(preserved, 'medium'), accepted: true, fixtures: [nativeFixture(cell, streamed)], upstreamBody: controls('medium'),
          })),
          { name: 'manual budget with an effort outside the domain', cell, operation: 'messages.create',
            input: input(preserved, 'xhigh'), accepted: false, calls: 0, fixtures: [] },
          { name: 'manual budget with effort on a translated Group', cell, operation: 'messages.create',
            input: input(translated, 'medium'), accepted: false, calls: 0, fixtures: [] },
        ],
      };
    },
  },
  {
    family: 'reasoning-summary-replay', modes: ['embedded', 'gateway-client'],
    test: 'a replayed reasoning item whose summary repeats its own text reaches Gemini as the thought alone, and another summary is refused',
    build: () => {
      // Grok Build's recorded second turn on a Gemini model: it copies the reasoning item's text into its summary.
      const recorded = JSON.parse(readFileSync(new URL('../../../../../../conformance/fixtures/grok_build_gemini_second_turn_request.json', import.meta.url), 'utf8'));
      const source = installed();
      const { registries } = installedCatalogue();
      const contracts = new Map<string, any>(registries.behaviorContract.behaviorContracts.map((row: any) => [row.behaviorContractId, row]));
      const domains = new Map<string, any>(registries.behaviorContract.parameterDomains.map((row: any) => [row.parameterDomainId, row]));
      const efforts = (group: any): string[][] => singleWireOperation<any>(group).effectiveBehaviorBindings
        .filter((binding: any) => contracts.get(binding.behaviorContractId)?.capabilityId === 'reasoning.control')
        .flatMap((binding: any) => binding.parameterBindings.filter((parameter: any) => parameter.parameterId === 'reasoning.effort'))
        .map((parameter: any) => domains.get(parameter.parameterDomainId)?.domain.values ?? []);
      const admits = (group: any, effort: string) => efforts(group).length > 0 && efforts(group).every((values) => values.includes(effort));
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false && row.deploymentIds.length === 1
        && row.clientDialectId === 'openai.responses' && singleWireOperation<any>(row).providerDialectId === 'google.generate-content'
        && ['conversation.history', 'tools.function-roundtrip', 'streaming.lifecycle'].every((capability) => row.capabilities.includes(capability))
        && admits(row, recorded.reasoning.effort));
      assert.ok(group, 'a reviewed Responses Group on a Gemini member that takes the recorded effort');
      const authority = retainAuthorityClosure(source, [group.groupId]);
      const cell = { dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: authority.deployments[0].upstreamModelId };
      const reasoningIndex = recorded.input.findIndex((item: any) => item.type === 'reasoning');
      const { stream: _stream, ...body } = recorded;
      const input = (summary?: string) => ({
        ...body, model: group.publicModelId,
        input: summary === undefined ? body.input : body.input.map((item: any, index: number) => index === reasoningIndex
          ? { ...item, summary: [{ type: 'summary_text', text: summary }] } : item),
      });
      // The recorded call's thought signature is held in the gateway's continuation ledger, which a single case has none of.
      const fidelity = { fidelity: 'best_effort', nativeHeaders: { 'x-tokedex-fidelity-policy': 'best_effort' } };
      return {
        authority,
        cases: [
          { name: 'recorded second turn', cell, operation: 'responses.stream', input: input(), ...fidelity,
            accepted: true, fixtures: [nativeFixture(cell, true)],
            // The thought reaches Gemini once, as the model turn's thought, and nothing is disclosed about its summary.
            checkGateway: ({ golden }: ReferenceRun) => {
              const thought = recorded.input[reasoningIndex].content[0].text;
              const contents = (golden.upstream as any)[0].body.contents;
              assert.deepEqual(contents.find((content: any) => content.role === 'model').parts[0], { text: thought, thought: true });
              assert.equal(JSON.stringify(contents).split(JSON.stringify(thought)).length, 2);
              assert.ok(!JSON.stringify(golden.outcome).includes(`$.input[${reasoningIndex}].summary`));
            } },
          { name: 'a summary of other work', cell, operation: 'responses.stream', input: input('A summary of other work.'), ...fidelity,
            accepted: false, calls: 0, fixtures: [], errorStatus: 422, issuePath: `$.input[${reasoningIndex}].summary` },
        ],
      };
    },
  },
  {
    family: 'messages-default-effort', modes: ['embedded', 'gateway-client'],
    test: 'a same-protocol Messages Group whose default effort differs from its host default sends it in a plain request, in strict too',
    build: () => {
      const source = installed('anthropic.messages');
      const deployments = deploymentsOf(source);
      const messages = 'anthropic.messages';
      const hostDefault = (row: any, id: string) => deployments.get(id)?.operations
        .find((operation: any) => operation.operationId === singleWireOperation<CompiledGroupOperation>(row).operationId)?.hostDefaultReasoningEffort;
      const differs = (row: any, id: string) => hostDefault(row, id) !== undefined && hostDefault(row, id) !== row.defaultReasoningEffort;
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === messages && singleWireOperation<CompiledGroupOperation>(row).providerDialectId === messages && row.defaultReasoningEffort
        // A Group that always sends its default would send it here whatever the host's.
        && !row.alwaysSendDefaultReasoningEffort && row.deploymentIds.some((id: string) => differs(row, id)));
      assert.ok(group, 'a same-protocol Messages Group whose default effort differs from a host default');
      const member = deployments.get(group.deploymentIds.find((id: string) => differs(group, id)));
      const preserved = servingAlone(source, group, member.deploymentId);
      const cell = { dialect: messages, upstreamModelId: member.upstreamModelId };
      const policy = (fidelity?: string) => fidelity === undefined ? {} : { fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } };
      const input = { model: preserved.publicModelId, messages: [{ role: 'user', content: 'Ready?' }], max_tokens: 4096 };
      // An output format is not a reasoning control: the default effort joins it.
      const format = { type: 'json_schema', schema: { type: 'object', properties: { ready: { type: 'boolean' } }, required: ['ready'], additionalProperties: false } };
      const honoursFormat = member.operations.some((operation: any) => operation.effectiveBehaviorBindings.some((binding: any) => binding.behaviorContractId === 'chat.output.json-schema'
        && binding.parameterBindings.some((parameter: any) => parameter.parameterDomainId === 'domain.control.honoring.exact.v1')));
      const formatted = (fidelity: string | undefined, served: Record<string, unknown>, withFormat = true) => (withFormat && fidelity === 'strict' && !honoursFormat
        ? { accepted: false, calls: 0, fixtures: [], errorStatus: 422, issuePath: '$.output_config.format.schema',
          messagePath: 'Choose a provider that enforces JSON schemas or remove the schema.' } : served);
      return {
        authority: retainAuthorityClosure(withGroups(source, [preserved]), [preserved.groupId]),
        cases: [
          ...[undefined, 'strict'].map((fidelity) => ({
            name: `plain request ${fidelity ?? 'with no policy'}`, cell, operation: 'messages.create', input, ...policy(fidelity),
            accepted: true, fixtures: [nativeFixture(cell, false)],
            upstreamBody: { output_config: { effort: preserved.defaultReasoningEffort } },
          })),
          ...[undefined, 'strict', 'best_effort'].map((fidelity) => ({
            name: `output format ${fidelity ?? 'with no policy'}`, cell, operation: 'messages.create',
            input: { ...input, output_config: { format } }, ...policy(fidelity),
            ...formatted(fidelity, { accepted: true, fixtures: [nativeFixture(cell, false)],
              upstreamBody: { output_config: { format, effort: preserved.defaultReasoningEffort } } }),
          })),
          // An empty output_config names no effort either.
          ...[undefined, 'strict', 'best_effort'].map((fidelity) => ({
            name: `empty output_config ${fidelity ?? 'with no policy'}`, cell, operation: 'messages.create',
            input: { ...input, output_config: {} }, ...policy(fidelity),
            accepted: true, fixtures: [nativeFixture(cell, false)],
            upstreamBody: { output_config: { effort: preserved.defaultReasoningEffort } },
          })),
          // Native token counting is admitted as its create request is.
          ...[[undefined, {}], [undefined, { format }], ['strict', { format }], ['best_effort', { format }]].map(([fidelity, config]: any) => ({
            name: `token count${config.format === undefined ? '' : ' with an output format'} ${fidelity ?? 'with no policy'}`, cell,
            operation: 'native.messages.count_tokens',
            input: { model: preserved.publicModelId, messages: input.messages, ...(config.format === undefined ? {} : { output_config: config }) }, ...policy(fidelity),
            ...formatted(fidelity, { accepted: true, fixtures: [{ json: { input_tokens: 17 } }],
              upstreamBody: { output_config: { ...config, effort: preserved.defaultReasoningEffort } } }, config.format !== undefined),
          })),
        ],
      };
    },
  },
  {
    family: 'messages-refused-budget-pair', modes: ['embedded', 'gateway-client'],
    test: 'a Messages host that refuses a thinking budget beside an effort gets adaptive thinking at the effort at best effort, and strict refuses the pair',
    build: () => {
      const source = installed('anthropic.messages');
      const deployments = deploymentsOf(source);
      const messages = 'anthropic.messages';
      const refusesPair = (id: string) => deployments.get(id)?.native?.messagesWire?.budgetWithEffort === 'refused';
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === messages && row.deploymentIds.some(refusesPair));
      assert.ok(group, 'a Messages Group with a host that refuses a thinking budget beside an effort');
      const member = deployments.get(group.deploymentIds.find(refusesPair));
      const preserved = servingAlone(source, group, member.deploymentId);
      const cell = { dialect: messages, upstreamModelId: member.upstreamModelId };
      const policy = (fidelity: string) => ({ fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } });
      const input = (controls: Record<string, unknown>) => ({ model: preserved.publicModelId, messages: [{ role: 'user', content: 'Ready?' }], max_tokens: 4096, ...controls });
      const budget = { type: 'enabled', budget_tokens: 1024 };
      const pair = input({ thinking: budget, output_config: { effort: 'high' } });
      const reported = ({ golden }: ReferenceRun) => {
        const report = (golden.exchanges[0] as any).response.headers['x-tokedex-fidelity-v1'];
        const { degradations } = JSON.parse(report);
        assert.deepEqual(degradations.map((item: any) => item.code), ['provider.degradation.anthropic.thinking_budget_omitted']);
        assert.deepEqual(degradations[0].reasoning, {
          requested: { mode: 'manual', effort: 'high', budgetTokens: 1024 },
          effective: { mode: 'adaptive', effort: 'high' },
        });
      };
      return {
        authority: retainAuthorityClosure(withGroups(source, [preserved]), [preserved.groupId]),
        cases: [
          { name: 'budget beside an effort at best effort', cell, operation: 'messages.create', input: pair, ...policy('best_effort'),
            accepted: true, fixtures: [nativeFixture(cell, false)], upstreamBody: { thinking: { type: 'adaptive' }, output_config: { effort: 'high' } },
            checkGateway: reported },
          { name: 'count a budget beside an effort at best effort', cell, operation: 'native.messages.count_tokens', input: pair, ...policy('best_effort'),
            accepted: true, fixtures: [{ json: { input_tokens: 17 } }], upstreamBody: { thinking: { type: 'adaptive' }, output_config: { effort: 'high' } },
            checkGateway: reported },
          { name: 'count a budget beside an effort under strict', cell, operation: 'native.messages.count_tokens', input: pair, ...policy('strict'),
            accepted: false, calls: 0, fixtures: [], errorStatus: 422 },
          { name: 'budget beside an effort under strict', cell, operation: 'messages.create', input: pair, ...policy('strict'),
            accepted: false, calls: 0, fixtures: [], errorStatus: 422 },
          { name: 'budget alone under strict', cell, operation: 'messages.create', input: input({ thinking: budget }), ...policy('strict'),
            accepted: true, fixtures: [nativeFixture(cell, false)], upstreamBody: { thinking: budget } },
        ],
      };
    },
  },
  {
    family: 'reasoning-default', modes: ['embedded', 'gateway-client'],
    test: 'native Messages sends the selected deployment’s omitted-reasoning default',
    build: () => {
      const { authority, cells } = qualificationAuthority();
      const deployment = authority.deployments.find((row: any) => row.native?.messagesWire?.omittedReasoning === 'adaptive')
        ?? authority.deployments.find((row: any) => row.trustedImplementationId === 'anthropic.direct' && row.native?.messagesWire?.adaptiveThinking === 'accepted');
      const cell = cells.find((row) => row.deploymentId === deployment?.deploymentId && row.dialect === 'anthropic.messages');
      assert.ok(cell, 'a native Messages deployment with a reviewed adaptive thinking contract');
      const groups = authority.deploymentGroups.filter((group: any) => group.publicModelId === cell.alias).map((group: any) => group.groupId);
      const input = { model: cell.alias, messages: [{ role: 'user', content: 'Ready?' }], max_tokens: 512 };
      const adaptive = { type: 'adaptive' };
      return {
        authority: retainAuthorityClosure(authority, groups),
        cases: [
          { name: 'omitted reasoning', cell, operation: 'messages.create', input, accepted: true, fixtures: [nativeFixture(cell, false)],
            checkGateway: ({ golden }: ReferenceRun) => assert.deepEqual((golden.upstream as any)[0].body.thinking,
              deployment.native.messagesWire.omittedReasoning === 'adaptive' ? adaptive : undefined) },
          { name: 'explicit adaptive reasoning', cell, operation: 'messages.create', input: { ...input, thinking: adaptive },
            accepted: true, fixtures: [nativeFixture(cell, false)], upstreamBody: { thinking: adaptive } },
        ],
      };
    },
  },
  {
    family: 'context-fit', modes: ['embedded', 'gateway-client'],
    test: 'context fit prefers a larger eligible window only when the text request needs it',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const dialect = 'openai.chat-completions';
      let pair: [any, any] | undefined;
      let group: any;
      for (const candidate of source.deploymentGroups) {
        if (!candidate.enabled || candidate.addressable === false || candidate.clientDialectId !== dialect || singleWireOperation<any>(candidate).providerDialectId !== dialect) continue;
        const members = candidate.deploymentIds.map((id: string) => deployments.get(id)).filter((member: any) => member.enabled && member.limits.contextWindowTokens);
        for (const [index, small] of members.entries()) {
          const large = members.slice(index + 1).find((member: any) => member.limits.contextWindowTokens > small.limits.contextWindowTokens + 128
            && member.providerId !== small.providerId && member.upstreamModelId === small.upstreamModelId);
          if (large && (!pair || small.limits.contextWindowTokens < pair[0].limits.contextWindowTokens)) {
            pair = [small, large];
            group = candidate;
          }
        }
      }
      assert.ok(group && pair, 'a Chat Group with differently sized provider windows for the same model');
      const [small, large] = pair;
      const cell = { dialect, upstreamModelId: small.upstreamModelId };
      return {
        authority: retainAuthorityClosure(source, [group.groupId]),
        // Only the two compared members are ready to serve.
        credentials: Object.fromEntries(pair.map((member: any) => [member.credentialResolverRef.reference, 'obvious-context-fixture-key'])),
        cases: [1, small.limits.contextWindowTokens * 4].map((size: number) => ({
          name: `text of ${size}`, cell, operation: 'chat.completions.create', accepted: true,
          input: { model: group.publicModelId, messages: [{ role: 'user', content: size === 1 ? 'a' : { $repeat: 'a', count: size } }], max_completion_tokens: 64 },
          fixtures: [nativeFixture(cell, false)],
          // A text that only fits the larger window goes there.
          ...(size === 1 ? {} : { checkGateway: ({ upstream }: ReferenceRun) => {
            assert.ok(upstream[0]!.url.startsWith(large.providerApiOrigin), `the larger window serves: ${upstream[0]!.url}`);
          } }),
        })).concat([{
          // The Group advertises the larger window, so when the member that fits
          // fails retryably the text is not retried on the one it does not fit.
          name: 'text the smaller window misses after the larger fails', cell, operation: 'chat.completions.create', accepted: false, calls: 1,
          input: { model: group.publicModelId, messages: [{ role: 'user', content: { $repeat: 'a', count: small.limits.contextWindowTokens * 4 } }], max_completion_tokens: 64 },
          fixtures: [{ status: 503, json: { error: { message: 'fixture unavailable' } } }],
          checkGateway: ({ upstream }: ReferenceRun) => {
            assert.equal(upstream.length, 1, 'only the member the text fits is tried');
            assert.ok(upstream[0]!.url.startsWith(large.providerApiOrigin), `the larger window was tried: ${upstream[0]!.url}`);
          },
        } as any]),
      };
    },
  },
  {
    family: 'context-fit-agent-history', modes: ['embedded', 'gateway-client'],
    test: 'context fit counts a coding agent’s unleased tool-call history as text, so its output reserve reaches the larger window',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const capabilities = new Map<string, string>(installedCatalogue().registries.behaviorContract.behaviorContracts.map((row: any) => [row.behaviorContractId, row.capabilityId]));
      const dialect = 'openai.chat-completions';
      // The reserve is the smaller window, so the larger needs room for the history beside it.
      const room = 1024;
      let pair: [any, any] | undefined;
      let group: any;
      for (const candidate of source.deploymentGroups) {
        if (!candidate.enabled || candidate.addressable === false || candidate.clientDialectId !== dialect || singleWireOperation<any>(candidate).providerDialectId !== dialect) continue;
        const operation = (member: any) => member.operations.find((entry: any) => entry.operationId === singleWireOperation<any>(candidate).operationId);
        // Each compared member takes the function-call round trip itself, with a plain key.
        const roundTrips = (member: any) => operation(member).effectiveBehaviorBindings.some((binding: any) => capabilities.get(binding.behaviorContractId) === 'tools.function-roundtrip');
        const keyed = (member: any) => resolveAuthProfile(operation(member)).type === 'bearer' && member.slotResolverRefs === undefined;
        const members = candidate.deploymentIds.map((id: string) => deployments.get(id))
          .filter((member: any) => member.enabled && member.limits.contextWindowTokens && roundTrips(member) && keyed(member));
        for (const [index, small] of members.entries()) {
          // No member's output maximum refuses the reserve, so only the window decides; the
          // smaller comes first, so authored order alone would send the history there.
          const takes = (member: any) => (member.limits.maxOutputTokens ?? Infinity) >= small.limits.contextWindowTokens;
          const large = members.slice(index + 1).find((member: any) => member.limits.contextWindowTokens >= small.limits.contextWindowTokens + room
            && member.providerId !== small.providerId && takes(member));
          if (large && takes(small) && (!pair || small.limits.contextWindowTokens < pair[0].limits.contextWindowTokens)) {
            pair = [small, large];
            group = candidate;
          }
        }
      }
      assert.ok(group && pair, 'a Chat Group whose keyed members take function tools with differently sized provider windows');
      const [small, large] = pair;
      const cell = { dialect, upstreamModelId: small.upstreamModelId };
      // A coding agent's turn after a tool call: no continuation lease holds the call.
      const input = (reserve: number) => ({ model: group.publicModelId, max_tokens: reserve,
        messages: [
          { role: 'user', content: 'Look up the fixture key.' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'call_fixture', type: 'function', function: { name: 'lookup', arguments: '{"key":"fixture"}' } }] },
          { role: 'tool', tool_call_id: 'call_fixture', content: 'The fixture value.' },
        ],
        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } } }] });
      const authority = retainAuthorityClosure(source, [group.groupId]);
      // A turn after a tool call is a follow-up, which retries its member in place before the walk moves on.
      const attempts: number = group.routingStrategy.followUpRetry?.attemptsPerDeployment ?? 1;
      const larger = (calls: number) => ({ upstream }: ReferenceRun) => {
        assert.equal(upstream.length, calls, 'only the member the history fits is tried');
        for (const request of upstream) assert.ok(request.url.startsWith(large.providerApiOrigin), `the larger window serves: ${request.url}`);
      };
      return {
        authority,
        // Only the two compared members are ready to serve.
        credentials: Object.fromEntries(pair.map((member: any) => [member.credentialResolverRef.reference, 'obvious-context-fixture-key'])),
        cases: [
          { name: 'tool history with a small reserve', cell, operation: 'chat.completions.create', accepted: true,
            input: input(64), fixtures: [nativeFixture(cell, false)] },
          { name: 'tool history with a reserve only the larger window holds', cell, operation: 'chat.completions.create', accepted: true,
            input: input(small.limits.contextWindowTokens), fixtures: [nativeFixture(cell, false)], checkGateway: larger(1) },
          { name: 'tool history the smaller window misses after the larger fails', cell, operation: 'chat.completions.create', accepted: false, calls: attempts,
            input: input(small.limits.contextWindowTokens), checkGateway: larger(attempts),
            fixtures: Array.from({ length: attempts }, () => ({ status: 503, json: { error: { message: 'fixture unavailable' } } })) },
        ],
      };
    },
  },
  {
    family: 'projection-report', modes: ['embedded', 'gateway-client'],
    test: 'Chat and Messages preserve the gateway disclosure when Responses output contains encrypted reasoning',
    build: ({ authority, cells }) => {
      const reportField = 'x-tokedex-fidelity-v1';
      const ciphertext = 'invented-private-reasoning';
      const summary = 'Visible plan.';
      const bufferedFixture = (cell: any) => {
        const { json } = nativeFixture(cell, false);
        const reasoning = { type: 'reasoning', id: 'rs_fixture', summary: [{ type: 'summary_text', text: summary }], encrypted_content: ciphertext };
        return { json: { ...json, output: [reasoning, ...json.output] } };
      };
      const responsesStream = (cell: any, stage: string) => {
        const response = nativeFixture(cell, false).json;
        const message = response.output[0];
        const reasoning = { type: 'reasoning', id: 'rs_fixture', summary: [] };
        const completed = { ...reasoning, encrypted_content: ciphertext };
        const events: any[] = [
          { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
          { type: 'response.output_item.added', output_index: 0, item: reasoning },
          { type: 'response.output_item.added', output_index: 1, item: { ...message, status: 'in_progress', content: [] } },
          { type: 'response.content_part.added', output_index: 1, item_id: message.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
          { type: 'response.output_text.delta', output_index: 1, item_id: message.id, content_index: 0, delta: message.content[0].text, logprobs: [] },
          { type: 'response.output_text.done', output_index: 1, item_id: message.id, content_index: 0, text: message.content[0].text, logprobs: [] },
          { type: 'response.content_part.done', output_index: 1, item_id: message.id, content_index: 0, part: message.content[0] },
          { type: 'response.output_item.done', output_index: 1, item: message },
          { type: 'response.output_item.done', output_index: 0, item: completed },
        ];
        if (stage !== 'interrupted') {
          const failed = stage === 'failure';
          events.push({ type: failed ? 'response.failed' : 'response.completed', response: {
            ...response, output: [completed, message], ...(failed ? { status: 'failed', error: { code: 'server_error', message: 'Fixture failure' } } : {}),
          } });
        }
        return { text: events.map((event, sequence_number) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join('') };
      };
      const cases: any[] = [];
      const source = installed();
      const deployments = deploymentsOf(source);
      const groupIds = new Set<string>(authority.deploymentGroups.map((group: any) => group.groupId));
      const combined = { ...source, deploymentGroups: [...authority.deploymentGroups,
        ...source.deploymentGroups.filter((group: any) => !groupIds.has(group.groupId))] };
      for (const cell of cells.filter((row: any) => row.dialect === 'openai.responses' && ['openai.chat-completions', 'anthropic.messages'].includes(row.clientDialect))) {
        const chat = cell.clientDialect === 'openai.chat-completions';
        // An effort-capable route would have no request loss to merge with the output omission.
        const drops = source.deploymentGroups.find((group: any) => group.enabled && group.addressable !== false
          && group.clientDialectId === cell.clientDialect && singleWireOperation<CompiledGroupOperation>(group).providerDialectId === cell.dialect
          && group.deploymentIds.length === 1 && deployments.get(group.deploymentIds[0]).providerId === 'openai'
          && singleWireOperation<CompiledGroupOperation>(group).fidelityAdmission.degradationDecisions.some((rule: any) => rule.degradationId === 'drop-unbound-reasoning-effort')
          && !singleWireOperation<CompiledGroupOperation>(group).effectiveBehaviorBindings.some((binding: any) => binding.parameterBindings.some((p: any) => p.parameterId === 'reasoning.effort')));
        assert.ok(drops, `a Responses route that omits ${cell.clientDialect} effort`);
        groupIds.add(drops.groupId);
        const unbound = { ...cell, model: drops.publicModelId, deploymentId: drops.deploymentIds[0],
          upstreamModelId: deployments.get(drops.deploymentIds[0]).upstreamModelId };
        for (const stage of ['buffered', 'completion', 'completion with omitted effort', 'failure', 'interrupted']) {
          const failed = stage === 'failure' || stage === 'interrupted';
          const buffered = stage === 'buffered';
          const omittedEffort = stage === 'completion with omitted effort';
          const route = omittedEffort ? unbound : cell;
          cases.push({
            name: `${cell.clientDialect} ${stage}`, cell: route, operation: `${chat ? 'chat.completions' : 'messages'}.${buffered ? 'create' : 'stream'}`,
            input: { model: route.model, messages: [{ role: 'user', content: 'Reply ready.' }], ...(chat ? {} : { max_tokens: 64 }),
              ...(omittedEffort ? (chat ? { reasoning_effort: 'high' } : { output_config: { effort: 'high' } }) : {}) },
            ...(omittedEffort ? { fidelity: 'best_effort', nativeHeaders: { 'x-tokedex-fidelity-policy': 'best_effort' } } : {}),
            fixtures: [buffered ? bufferedFixture(cell) : responsesStream(route, stage)], accepted: !failed, calls: 1,
            sensitiveValues: [ciphertext],
            // The reasoning summary is visible; the ciphertext is withheld and disclosed once, in the stream's report.
            checkGateway: ({ golden }: ReferenceRun) => {
              assert.ok(!JSON.stringify(golden.outcome).includes(ciphertext), 'ciphertext must remain private');
              const outcome = golden.outcome as any;
              if (failed) {
                assert.equal(outcome.accepted, false);
                assert.deepEqual(outcome.error.projectionReport.degradations.map((item: any) => item.code), ['provider.degradation.response.encrypted_reasoning_omitted']);
                return;
              }
              if (buffered) {
                const visible = chat ? [outcome.result.choices[0].message.reasoning_content, outcome.result.choices[0].message.content]
                  : outcome.result.content.map((part: any) => part.thinking ?? part.text);
                assert.deepEqual(visible, [summary, 'ready λ']);
                return;
              }
              const frames = outcome.result.filter((packet: any) => packet[reportField]);
              assert.equal(frames.length, 1, 'one report per stream');
              if (chat) assert.deepEqual(frames[0].choices, []);
              else assert.equal(frames[0].type, 'message_delta');
              const losses = frames[0][reportField].degradations;
              assert.deepEqual(losses.map((item: any) => item.code), [
                ...(omittedEffort ? ['provider.degradation.openai.reasoning_effort_omitted'] : []),
                'provider.degradation.response.encrypted_reasoning_omitted',
              ]);
              if (omittedEffort) {
                const header = JSON.parse((golden.exchanges[0] as any).response.headers[reportField]);
                assert.deepEqual(header.degradations[0].reasoning, { requested: { effort: 'high' }, effective: {} });
                assert.equal(losses[0].reason, header.degradations[0].reason);
                assert.ok(!Object.hasOwn(losses[0], 'reasoning'), 'strict v1 readers require the original event shape');
              }
            },
          });
        }
      }
      return { authority: retainAuthorityClosure(combined, [...groupIds]), cases };
    },
  },
  {
    family: 'cohere-degradations', modes: ['embedded', 'gateway-client'],
    test: 'a Responses caller on Cohere has its prompt-cache hint dropped by default and its tool namespace flattened at best effort, each reported',
    build: () => {
      const source = installed();
      const decides = (group: any, path: string, feature: string) => singleWireOperation<any>(group).fidelityAdmission.degradationDecisions
        .some((decision: any) => decision.clientDialectId === 'openai.responses' && decision.when.canonicalPath === path && decision.when.semanticFeatureId === feature);
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false && row.deploymentIds.length === 1
        && row.clientDialectId === 'openai.responses' && singleWireOperation<any>(row).providerDialectId === 'cohere.chat'
        && singleWireOperation<any>(row).fidelityAdmission.defaultMode === 'best_effort'
        && decides(row, '$.promptCache', 'advisory.prompt-cache-hint') && decides(row, '$.tools', 'operational.tool-namespace'));
      assert.ok(group, 'a reviewed Responses Group on Cohere that drops a cache hint by default and flattens a tool namespace');
      const authority = retainAuthorityClosure(source, [group.groupId]);
      const cell = { dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: authority.deployments[0].upstreamModelId };
      const policy = (fidelity?: string) => fidelity === undefined ? {} : { fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } };
      const base = { model: group.publicModelId, input: 'Reply ready.', store: false, max_output_tokens: 64 };
      // Grok Build and Kimi Code send a cache key and no fidelity policy.
      const cached = { ...base, prompt_cache_key: 'fixture-session' };
      // Codex sends best effort and groups its tools in a namespace.
      const parameters = { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] };
      const namespaced = { ...base, tools: [{ type: 'namespace', name: 'fixture_tools', description: 'Fixture tools', tools: [
        { type: 'function', name: 'lookup', description: 'Look a key up', parameters },
        { type: 'function', name: 'search', parameters },
      ] }] };
      const reported = (code: string) => ({ golden }: ReferenceRun) => {
        const { outcome, upstream } = golden as any;
        assert.deepEqual(outcome.result['x-tokedex-fidelity-v1'].degradations.map((item: any) => [item.code, item.path]), [[code, code.endsWith('prompt_cache_hint_omitted') ? '$.promptCache' : '$.tools']]);
        assert.ok(!JSON.stringify(upstream).includes('fixture-session'), 'the cache key is not sent');
      };
      return {
        authority,
        cases: [
          { name: 'cache key with no policy', cell, operation: 'responses.create', input: cached, ...policy(),
            accepted: true, fixtures: [nativeFixture(cell, false)], checkGateway: reported('provider.degradation.cohere.prompt_cache_hint_omitted') },
          { name: 'cache key with no policy streamed', cell, operation: 'responses.stream', input: cached, ...policy(),
            accepted: true, fixtures: [nativeFixture(cell, true)] },
          { name: 'cache key under strict', cell, operation: 'responses.create', input: cached, ...policy('strict'),
            accepted: false, calls: 0, fixtures: [], errorStatus: 422, issuePath: '$.promptCache' },
          { name: 'tool namespace at best effort', cell, operation: 'responses.create', input: namespaced, ...policy('best_effort'),
            accepted: true, fixtures: [nativeFixture(cell, false)],
            checkGateway: (run: ReferenceRun) => {
              reported('provider.degradation.cohere.tool_namespace_flattened')(run);
              const tools = (run.golden.upstream as any)[0].body.tools;
              assert.deepEqual(tools.map((tool: any) => tool.function.name), ['fixture_tools__lookup', 'fixture_tools__search']);
            } },
          { name: 'tool namespace under strict', cell, operation: 'responses.create', input: namespaced, ...policy('strict'),
            accepted: false, calls: 0, fixtures: [], errorStatus: 422 },
        ],
      };
    },
  },
  {
    family: 'bedrock-degradations', modes: ['embedded', 'gateway-client'],
    test: 'a caller on a Bedrock model has what Bedrock cannot take dropped or rewritten, each reported, and refused under strict',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const onBedrock = (clientDialectId: string, providerDialectId: string, path: string) => {
        // Another host may serve the model too, so Bedrock's member answers alone.
        const bedrockAlone = (row: any) => servingAlone(source, row, row.deploymentIds.find((id: string) => deployments.get(id).providerId === 'amazon-bedrock'));
        const group = source.deploymentGroups.filter((row: any) => row.enabled && row.addressable !== false
          && row.clientDialectId === clientDialectId && singleWireOperation<CompiledGroupOperation>(row).providerDialectId === providerDialectId
          && row.deploymentIds.some((id: string) => deployments.get(id).providerId === 'amazon-bedrock')).map(bedrockAlone)
          .find((row: any) => singleWireOperation<CompiledGroupOperation>(row).fidelityAdmission.degradationDecisions.some((decision: any) => decision.clientDialectId === clientDialectId && decision.when.canonicalPath === path));
        assert.ok(group, `a ${clientDialectId} Group on Bedrock's ${providerDialectId} that drops ${path}`);
        return group;
      };
      const converse = onBedrock('openai.responses', 'bedrock.converse', '$.promptCache');
      const converseMessages = onBedrock('anthropic.messages', 'bedrock.converse', '$.metadata');
      const converseChat = onBedrock('openai.chat-completions', 'bedrock.converse', '$.input');
      const runtime = onBedrock('anthropic.messages', 'openai.responses', '$.metadata');
      const cellOf = (group: any) => ({ dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: deployments.get(group.deploymentIds[0]).upstreamModelId });
      const policy = (fidelity?: string) => fidelity === undefined ? {} : { fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } };
      const answer = { json: { output: { message: { role: 'assistant', content: [{ text: 'ready λ' }] } }, stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 }, metrics: { latencyMs: 1 } } };
      const base = { model: converse.publicModelId, input: 'Reply ready.', store: false, max_output_tokens: 64 };
      // Grok Build and Kimi Code send a cache key and no fidelity policy; Codex groups its tools in a namespace.
      const cached = { ...base, prompt_cache_key: 'fixture-session' };
      const parameters = { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] };
      const namespaced = { ...base, client_metadata: { session_id: 'fixture-session' }, tools: [{ type: 'namespace', name: 'fixture_tools', description: 'Fixture tools', tools: [{ type: 'function', name: 'lookup', description: 'Look a key up', parameters }] }] };
      const message = (userId: string) => ({ model: runtime.publicModelId, max_tokens: 64, metadata: { user_id: userId }, messages: [{ role: 'user', content: 'Reply ready.' }] });
      const reported = (...codes: string[]) => ({ golden }: ReferenceRun) => {
        const report = JSON.parse((golden.exchanges[0] as any).response.headers['x-tokedex-fidelity-v1']);
        assert.deepEqual(report.degradations.map((item: any) => item.code), codes);
      };
      // Claude Code's captured shape: betas, a system block list, a system message after the user's, and a user id.
      const marked = { cache_control: { type: 'ephemeral' } };
      const tool = { name: 'lookup', description: 'Look a key up', input_schema: parameters };
      const claudeCode = { model: converseMessages.publicModelId, max_tokens: 64, tools: [tool], metadata: { user_id: 'fixture-user' },
        system: [{ type: 'text', text: 'You are a coding agent.' }, { type: 'text', text: 'Work in the repository.', ...marked }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'First' }, { type: 'text', text: 'Reply ready.', ...marked }] }, { role: 'system', content: 'Keep it brief.' }] };
      const betas = { 'anthropic-beta': 'claude-code-20250219,interleaved-thinking-2025-05-14' };
      // Kimi Code's: thinking turned off, and a cached tool.
      const kimiCode = { model: converseMessages.publicModelId, max_tokens: 64, tools: [{ ...tool, ...marked }], thinking: { type: 'disabled' }, metadata: { user_id: 'fixture-user' },
        messages: [{ role: 'user', content: 'Reply ready.' }] };
      // A Chat caller's system message after a tool result.
      const chat = { model: converseChat.publicModelId, max_tokens: 64, tools: [{ type: 'function', function: { name: 'lookup', description: 'Look a key up', parameters } }],
        messages: [
          { role: 'system', content: 'You are a coding agent.' }, { role: 'user', content: 'Look it up.' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'call_fixture', type: 'function', function: { name: 'lookup', arguments: '{"key":"a"}' } }] },
          { role: 'tool', tool_call_id: 'call_fixture', content: 'ready' }, { role: 'system', content: 'Keep it brief.' },
        ] };
      const hoisted = 'provider.degradation.bedrock.non_leading_instruction_hoisted';
      const reportedOnMessages = (...names: string[]) => ({ golden }: ReferenceRun) => {
        const report = JSON.parse((golden.exchanges[0] as any).response.headers['x-tokedex-fidelity-v1']);
        assert.deepEqual(report.degradations.map((item: any) => item.code).sort(), names.map((name) => `provider.degradation.bedrock.${name}`).sort());
        assert.doesNotMatch(JSON.stringify((golden as any).upstream), /fixture-user|cache_control/u);
      };
      // Claude Code's user id is JSON, which Bedrock's metadata takes no quote or brace of.
      const refused = '{"device_id":"fixture"}';
      return {
        authority: retainAuthorityClosure(withGroups(source, [converse, converseMessages, converseChat, runtime]), [converse.groupId, converseMessages.groupId, converseChat.groupId, runtime.groupId]),
        cases: [
          { name: 'cache key with no policy', cell: cellOf(converse), operation: 'responses.create', input: cached, ...policy(),
            accepted: true, fixtures: [answer], checkGateway: reported('provider.degradation.bedrock.prompt_cache_hint_omitted') },
          { name: 'cache key under strict', cell: cellOf(converse), operation: 'responses.create', input: cached, ...policy('strict'),
            accepted: false, calls: 0, fixtures: [], errorStatus: 422, issuePath: '$.promptCache' },
          { name: 'tool namespace at best effort', cell: cellOf(converse), operation: 'responses.create', input: namespaced, ...policy('best_effort'),
            accepted: true, fixtures: [answer],
            checkGateway: (run: ReferenceRun) => {
              reported('provider.degradation.bedrock.tool_namespace_flattened')(run);
              assert.equal((run.golden.upstream as any)[0].body.toolConfig.tools[0].toolSpec.name, 'fixture_tools__lookup');
            } },
          { name: 'Claude Code with no policy', cell: cellOf(converseMessages), operation: 'messages.create', input: claudeCode, nativeHeaders: betas,
            accepted: true, fixtures: [answer],
            checkGateway: (run: ReferenceRun) => {
              reportedOnMessages('public_beta_omitted', 'cache_control_omitted', 'request_metadata_omitted', 'non_leading_instruction_hoisted')(run);
              assert.deepEqual((run.golden.upstream as any)[0].body.messages, [{ role: 'user', content: [{ text: 'First' }, { text: 'Reply ready.' }, { text: 'Keep it brief.' }] }]);
            } },
          { name: 'Claude Code under strict', cell: cellOf(converseMessages), operation: 'messages.create', input: claudeCode, fidelity: 'strict', nativeHeaders: { ...betas, 'x-tokedex-fidelity-policy': 'strict' },
            accepted: false, calls: 0, fixtures: [], errorStatus: 422 },
          { name: 'Kimi Code with no policy', cell: cellOf(converseMessages), operation: 'messages.create', input: kimiCode,
            accepted: false, calls: 0, fixtures: [], errorStatus: 422, messagePath: '$.reasoning.effort' },
          { name: 'Chat system message after a tool result', cell: cellOf(converseChat), operation: 'chat.completions.create', input: chat, ...policy(),
            accepted: true, fixtures: [answer],
            checkGateway: (run: ReferenceRun) => {
              reported(hoisted)(run);
              const body = (run.golden.upstream as any)[0].body;
              assert.deepEqual([body.system, body.messages.at(-1).content.at(-1)], [[{ text: 'You are a coding agent.' }], { text: 'Keep it brief.' }]);
            } },
          { name: 'Chat system message after a tool result under strict', cell: cellOf(converseChat), operation: 'chat.completions.create', input: chat, ...policy('strict'),
            accepted: false, calls: 0, fixtures: [], errorStatus: 422, issuePath: '$.input' },
          { name: 'refused metadata at best effort', cell: cellOf(runtime), operation: 'messages.create', input: message(refused), ...policy('best_effort'),
            accepted: true, fixtures: [nativeFixture(cellOf(runtime), false)],
            checkGateway: (run: ReferenceRun) => {
              reported('provider.degradation.openai.request_metadata_omitted')(run);
              assert.equal((run.golden.upstream as any)[0].body.metadata, undefined);
            } },
          { name: 'refused metadata under strict', cell: cellOf(runtime), operation: 'messages.create', input: message(refused), ...policy('strict'),
            accepted: false, calls: 0, fixtures: [], errorStatus: 422, issuePath: '$.metadata' },
          { name: 'metadata Bedrock takes', cell: cellOf(runtime), operation: 'messages.create', input: message('fixture-user'), ...policy('strict'),
            accepted: true, fixtures: [nativeFixture(cellOf(runtime), false)],
            checkGateway: ({ golden }: ReferenceRun) => assert.deepEqual((golden.upstream as any)[0].body.metadata, { user_id: 'fixture-user' }) },
        ],
      };
    },
  },
  {
    family: 'cohere-messages-degradations', modes: ['embedded', 'gateway-client'],
    test: 'a Messages caller on Cohere has what it sends for Anthropic alone dropped by default, each reported, and refused under strict',
    build: () => {
      const source = installed();
      const betaCode = 'provider.degradation.cohere.public_beta_omitted';
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false && row.deploymentIds.length === 1
        && row.clientDialectId === 'anthropic.messages' && singleWireOperation<any>(row).providerDialectId === 'cohere.chat'
        && singleWireOperation<any>(row).fidelityAdmission.degradationDecisions.some((decision: any) => decision.resultContract.reportCode === betaCode));
      assert.ok(group, 'a reviewed Messages Group on Cohere that drops an Anthropic beta');
      const authority = retainAuthorityClosure(source, [group.groupId]);
      const cell = { dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: authority.deployments[0].upstreamModelId };
      const headers = (values: Record<string, string>) => Object.keys(values).length === 0 ? {} : { nativeHeaders: values };
      const tool = { name: 'lookup', description: 'Look a key up', input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } };
      const cached = { cache_control: { type: 'ephemeral' } };
      // Claude Code's captured shape: betas, a system block list, a system message after the user's, and a user id.
      const claudeCode = { model: group.publicModelId, max_tokens: 1024, tools: [tool], metadata: { user_id: 'fixture-user' },
        system: [{ type: 'text', text: 'You are a coding agent.' }, { type: 'text', text: 'Work in the repository.', ...cached }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'First' }, { type: 'text', text: 'Reply ready.', ...cached }] }, { role: 'system', content: 'Keep it brief.' }] };
      const betas = { 'anthropic-beta': 'claude-code-20250219,interleaved-thinking-2025-05-14,effort-2025-11-24' };
      // Kimi Code's: thinking turned off, and a cached tool.
      const kimiCode = { model: group.publicModelId, max_tokens: 1024, tools: [{ ...tool, ...cached }], thinking: { type: 'disabled' }, metadata: { user_id: 'fixture-session' },
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply ready.' }] }] };
      const reported = (names: readonly string[]) => ({ golden }: ReferenceRun) => {
        const report = JSON.parse((golden.exchanges[0] as any).response.headers['x-tokedex-fidelity-v1']);
        assert.deepEqual(report.degradations.map((item: any) => item.code).sort(), names.map((name) => `provider.degradation.cohere.${name}`).sort());
        assert.doesNotMatch(JSON.stringify((golden as any).upstream), /fixture-user|fixture-session|cache_control/u);
      };
      return {
        authority,
        cases: [
          { name: 'Claude Code with no policy', cell, operation: 'messages.create', input: claudeCode, ...headers(betas),
            accepted: true, fixtures: [nativeFixture(cell, false)], checkGateway: reported(['public_beta_omitted', 'cache_control_omitted', 'request_metadata_omitted']) },
          { name: 'Claude Code with no policy streamed', cell, operation: 'messages.stream', input: claudeCode, ...headers(betas),
            accepted: true, fixtures: [nativeFixture(cell, true)] },
          { name: 'Claude Code under strict', cell, operation: 'messages.create', input: claudeCode, fidelity: 'strict', ...headers({ ...betas, 'x-tokedex-fidelity-policy': 'strict' }),
            accepted: false, calls: 0, fixtures: [], errorStatus: 422 },
          { name: 'Kimi Code with no policy', cell, operation: 'messages.create', input: kimiCode,
            accepted: false, calls: 0, fixtures: [], errorStatus: 422, messagePath: '$.reasoning.effort' },
          { name: 'request metadata under strict', cell, operation: 'messages.create', fidelity: 'strict', ...headers({ 'x-tokedex-fidelity-policy': 'strict' }),
            input: { model: group.publicModelId, max_tokens: 1024, metadata: { user_id: 'fixture-user' }, messages: [{ role: 'user', content: 'Reply ready.' }] },
            accepted: false, calls: 0, fixtures: [], errorStatus: 422, issuePath: '$.metadata' },
        ],
      };
    },
  },
  {
    family: 'cohere-plan-replay', modes: ['embedded', 'gateway-client'],
    test: 'a Messages caller replays a Cohere tool plan as thinking, which a Cohere model without a thinking mode gets back as a plan',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const reasons = (row: any) => deployments.get(row.deploymentIds[0]).operations.some((operation: any) => operation.operationId === singleWireOperation<any>(row).operationId
        && operation.effectiveBehaviorBindings.some((binding: any) => binding.behaviorContractId === COHERE_REASONING_CONTRACT));
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false && row.deploymentIds.length === 1
        && row.clientDialectId === 'anthropic.messages' && singleWireOperation<any>(row).providerDialectId === 'cohere.chat' && !reasons(row));
      assert.ok(group, 'a reviewed Messages Group on a Cohere model without a thinking mode');
      const authority = retainAuthorityClosure(source, [group.groupId]);
      const cell = { dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: authority.deployments[0].upstreamModelId };
      const tool = { name: 'lookup', description: 'Look a key up', input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } };
      const plan = 'I will look the key up.';
      const input = { model: group.publicModelId, max_tokens: 1024, tools: [tool], messages: [
        { role: 'user', content: 'Look the key up.' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: plan, signature: '' }, { type: 'tool_use', id: 'call_lookup', name: 'lookup', input: { key: 'value' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_lookup', content: 'found' }] },
      ] };
      return {
        authority,
        cases: [false, true].map((streamed) => ({ name: streamed ? 'after a tool call streamed' : 'after a tool call', cell, operation: `messages.${streamed ? 'stream' : 'create'}`, input,
          accepted: true, fixtures: [nativeFixture(cell, streamed)],
          checkGateway: ({ golden }: ReferenceRun) => {
            const turn = (golden as any).upstream[0].body.messages.find((message: any) => message.role === 'assistant');
            assert.equal(turn.tool_plan, plan);
            assert.ok(!JSON.stringify(turn).includes('thinking'), 'the model is sent no thinking');
          } })),
      };
    },
  },
  {
    family: 'chat-instructions-role', modes: ['embedded', 'gateway-client'],
    test: 'a Chat host that refuses the developer role gets instructions and developer messages as system, and a named Responses message keeps its name',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const chat = 'openai.chat-completions';
      // Instructions as system, with system messages taken anywhere, so only the role changes.
      const systemRole = (deployment: any) => {
        const host = openAiCompatibleHost(deployment.providerId);
        return host?.instructionsRole === 'system' && host.systemMessages === undefined && !deployment.operations.some((operation: any) =>
          operation.effectiveBehaviorBindings.some((binding: any) => binding.behaviorContractId === 'behavior.chat.leading-system-message.v1'));
      };
      const alone = (dialect: string, deploymentId: string) => source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === dialect && singleWireOperation<any>(row).providerDialectId === chat && row.deploymentIds.length === 1 && row.deploymentIds[0] === deploymentId);
      const member = [...deployments.values()].find((deployment: any) => systemRole(deployment)
        && alone('openai.responses', deployment.deploymentId) && alone(chat, deployment.deploymentId));
      assert.ok(member, 'a Chat member of a host that takes instructions as system, served alone to Responses and Chat');
      const responses = alone('openai.responses', member.deploymentId);
      const completions = alone(chat, member.deploymentId);
      const cell = { dialect: chat, upstreamModelId: member.upstreamModelId };
      const policy = { fidelity: 'strict', nativeHeaders: { 'x-tokedex-fidelity-policy': 'strict' } };
      // Codex's shape: instructions, a developer item, then the user turn, here named.
      const codex = { model: responses.publicModelId, max_output_tokens: 1024, store: false, instructions: 'You are a coding agent.',
        input: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Sandbox: read-only.' }] },
          { type: 'message', role: 'user', name: 'ana', content: [{ type: 'input_text', text: 'Reply ready.' }] }] };
      const completionsInput = { model: completions.publicModelId, max_completion_tokens: 1024,
        messages: [{ role: 'developer', content: 'Sandbox: read-only.' }, { role: 'user', content: 'Reply ready.' }] };
      // Every instruction is a system message and none is developer; a named user turn keeps its name.
      const asSystem = (expected: readonly (readonly [string, string | null])[]) => ({ upstream }: ReferenceRun) => {
        const sent = (upstream[0]!.body as any).messages;
        assert.deepEqual(sent.map((message: any) => [message.role, message.name ?? null]), expected);
        assert.ok(!sent.some((message: any) => message.role === 'developer'), JSON.stringify(sent));
      };
      return {
        authority: retainAuthorityClosure(source, [responses.groupId, completions.groupId]),
        cases: [
          ...[false, true].map((streamed) => ({
            name: `Codex instructions and developer item ${streamed ? 'stream' : 'create'}`, cell, operation: `responses.${streamed ? 'stream' : 'create'}`,
            input: codex, ...policy, accepted: true, fixtures: [nativeFixture(cell, streamed)],
            checkGateway: asSystem([['system', null], ['system', null], ['user', 'ana']]),
          })),
          { name: 'Chat developer message', cell, operation: 'chat.completions.create', input: completionsInput, ...policy,
            accepted: true, fixtures: [nativeFixture(cell, false)], checkGateway: asSystem([['system', null], ['user', null]]) },
        ],
      };
    },
  },
  {
    family: 'empty-reasoning-replay', modes: ['embedded', 'gateway-client'],
    test: 'a replayed reasoning item whose only summary is empty reaches a Chat host as nothing, and one that says something is left out and reported',
    build: () => {
      // Kimi Code's recorded second turn: its reasoning item carries one empty summary part.
      const recorded = JSON.parse(readFileSync(new URL('../../../../../../conformance/fixtures/kimi_code_chat_second_turn_request.json', import.meta.url), 'utf8'));
      const source = installed();
      // Kimi Code names no policy and sends a cache key, which the Group drops by default.
      const dropsCacheHint = (group: any) => singleWireOperation<any>(group).fidelityAdmission.defaultMode === 'best_effort'
        && singleWireOperation<any>(group).fidelityAdmission.degradationDecisions.some((decision: any) => decision.when.canonicalPath === '$.promptCache' && decision.action === 'omit');
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false && row.deploymentIds.length === 1
        && row.clientDialectId === 'openai.responses' && singleWireOperation<any>(row).providerDialectId === 'openai.chat-completions'
        && ['conversation.history', 'tools.function-roundtrip', 'streaming.lifecycle', 'reasoning.control'].every((capability) => row.capabilities.includes(capability))
        && dropsCacheHint(row));
      assert.ok(group, 'a reviewed Responses Group on a reasoning Chat member that drops a cache hint by default');
      const authority = retainAuthorityClosure(source, [group.groupId]);
      const cell = { dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: authority.deployments[0].upstreamModelId };
      const reasoningIndex = recorded.input.findIndex((item: any) => item.type === 'reasoning');
      const { stream: _stream, ...body } = recorded;
      const input = (summary?: string) => ({
        ...body, model: group.publicModelId,
        input: summary === undefined ? body.input : body.input.map((item: any, index: number) => index === reasoningIndex
          ? { ...item, summary: [{ type: 'summary_text', text: summary }] } : item),
      });
      // The tool turn reaches the host whole, with no reasoning text and nothing disclosed about the item.
      const intact = ({ golden, upstream }: ReferenceRun) => {
        const sent = (upstream[0]!.body as any).messages;
        assert.deepEqual(sent.map((message: any) => message.role), ['system', 'user', 'assistant', 'tool']);
        const assistant = sent[2];
        assert.deepEqual(assistant.tool_calls.map((call: any) => call.function.name), ['Write']);
        assert.ok(Object.entries(assistant).every(([key, value]) => !key.startsWith('reasoning') || value === ''), JSON.stringify(assistant));
        assert.match(String(sent[3].content), /^Wrote 20 bytes to \/work\/hello\.py/u);
        assert.ok(!JSON.stringify(golden.outcome).includes(`$.input[${reasoningIndex}]`));
      };
      return {
        authority,
        cases: [
          ...[false, true].map((streamed) => ({
            name: `recorded second turn ${streamed ? 'stream' : 'create'}`, cell, operation: `responses.${streamed ? 'stream' : 'create'}`, input: input(),
            accepted: true, fixtures: [nativeFixture(cell, streamed)], checkGateway: intact,
          })),
          { name: 'a summary that says something', cell, operation: 'responses.create', input: input('Writing the file.'),
            accepted: true, fixtures: [nativeFixture(cell, false)], checkGateway: ({ golden, upstream }: ReferenceRun) => {
              assert.ok(!JSON.stringify(upstream[0]!.body).includes('Writing the file.'));
              assert.match(JSON.stringify(golden.outcome), /foreign_reasoning_state_dropped/u);
            } },
        ],
      };
    },
  },
  {
    family: 'echoed-reasoning-envelope-replay', modes: ['embedded', 'gateway-client'],
    test: 'a replayed plain reasoning envelope whose summary and content both repeat its text reaches a Chat host strictly as that text, and a differing echo does not',
    build: () => {
      // Grok Build's recorded second turn on a router: it echoes the envelope's text as both summary and content.
      const recorded = JSON.parse(readFileSync(new URL('../../../../../../conformance/fixtures/grok_build_router_second_turn_request.json', import.meta.url), 'utf8'));
      const source = installed();
      const { registries } = installedCatalogue();
      const contracts = new Map<string, any>(registries.behaviorContract.behaviorContracts.map((row: any) => [row.behaviorContractId, row]));
      const domains = new Map<string, any>(registries.behaviorContract.parameterDomains.map((row: any) => [row.parameterDomainId, row]));
      const efforts = (group: any): string[][] => singleWireOperation<any>(group).effectiveBehaviorBindings
        .filter((binding: any) => contracts.get(binding.behaviorContractId)?.capabilityId === 'reasoning.control')
        .flatMap((binding: any) => binding.parameterBindings.filter((parameter: any) => parameter.parameterId === 'reasoning.effort'))
        .map((parameter: any) => domains.get(parameter.parameterDomainId)?.domain.values ?? []);
      const admits = (group: any, effort: string) => efforts(group).length > 0 && efforts(group).every((values) => values.includes(effort));
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false && row.deploymentIds.length === 1
        && row.clientDialectId === 'openai.responses' && singleWireOperation<any>(row).providerDialectId === 'openai.chat-completions'
        && ['conversation.history', 'tools.function-roundtrip', 'streaming.lifecycle', 'reasoning.control'].every((capability) => row.capabilities.includes(capability))
        && admits(row, recorded.reasoning.effort));
      assert.ok(group, 'a reviewed Responses Group on a reasoning Chat member that takes the recorded effort');
      const authority = retainAuthorityClosure(source, [group.groupId]);
      const cell = { dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: authority.deployments[0].upstreamModelId };
      const reasoningIndex = recorded.input.findIndex((item: any) => item.type === 'reasoning');
      const thought = recorded.input[reasoningIndex].content[0].text;
      // A strict request cannot have its cache hint dropped, so the case leaves it out.
      const { stream: _stream, prompt_cache_key: _cacheKey, ...body } = recorded;
      const input = (echo: { summary?: string; content?: string } = {}) => ({
        ...body, model: group.publicModelId,
        input: body.input.map((item: any, index: number) => index !== reasoningIndex ? item : {
          ...item,
          ...(echo.summary === undefined ? {} : { summary: [{ type: 'summary_text', text: echo.summary }] }),
          ...(echo.content === undefined ? {} : { content: [{ type: 'reasoning_text', text: echo.content }] }),
        }),
      });
      const policy = { fidelity: 'strict', nativeHeaders: { 'x-tokedex-fidelity-policy': 'strict' } };
      // The thought reaches the host once, as the tool turn's reasoning.
      const replayed = ({ golden, upstream }: ReferenceRun) => {
        const sent = (upstream[0]!.body as any).messages;
        const assistant = sent.find((message: any) => message.role === 'assistant');
        assert.deepEqual(assistant.tool_calls.map((call: any) => call.function.name), ['write', 'run_terminal_command']);
        assert.ok(Object.entries(assistant).some(([key, value]) => key.startsWith('reasoning') && value === thought), JSON.stringify(assistant));
        assert.equal(JSON.stringify(sent).split(JSON.stringify(thought).slice(1, -1)).length, 2);
        assert.ok(!JSON.stringify(golden.outcome).includes(`$.input[${reasoningIndex}]`));
      };
      return {
        authority,
        cases: [
          ...[false, true].map((streamed) => ({
            name: `recorded second turn ${streamed ? 'stream' : 'create'}`, cell, operation: `responses.${streamed ? 'stream' : 'create'}`, input: input(), ...policy,
            accepted: true, fixtures: [nativeFixture(cell, streamed)], checkGateway: replayed,
          })),
          ...[{ content: 'Other work.' }, { summary: 'Other work.' }].map((echo) => ({
            name: `${echo.content === undefined ? 'a summary' : 'content'} of other work`, cell, operation: 'responses.create', input: input(echo), ...policy,
            accepted: false, calls: 0, fixtures: [], errorStatus: 422, issuePath: `$.input[${reasoningIndex}].encryptedContent`,
          })),
        ],
      };
    },
  },
  {
    family: 'hosted-search', modes: ['embedded', 'gateway-client'],
    test: 'a reviewed Chat search preserves provider execution and citations across caller APIs',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const member = [...deployments.values()].find((deployment) => deployment.enabled
        && openAiCompatibleHost(deployment.providerId)?.webSearchTool === 'deepseek_web_search'
        && deployment.operations.some((op: any) => op.fidelityAdmission.degradationDecisions
          .some((d: any) => d.degradationId === 'translate-hosted-web-search' && d.clientDialectId === 'openai.responses')));
      assert.ok(member, 'a reviewed DeepSeek hosted search deployment');
      const pin = { providers: [member.providerId], nativeHeaders: { 'x-tokedex-provider': member.providerId, 'x-tokedex-fidelity-policy': 'best_effort' }, fidelity: 'best_effort' };
      const cell = { dialect: 'openai.chat-completions', upstreamModelId: member.upstreamModelId };
      const url = 'https://example.org/rfc';
      const text = 'HTTP Semantics';
      const query = 'RFC 9110';
      const evidence = {
        server_tool_calls: [{ calls: [{ type: 'deepseek_web_search', id: 'call_search', status: 'completed',
          action: { type: 'search', queries: [query] }, sources: [{ url }] }] }],
        annotations: [{ type: 'url_citation', url_citation: { url, title: text, start_index: 0, end_index: text.length } }],
      };
      const reply = nativeFixture(cell, false, text);
      Object.assign(reply.json.choices[0].message, evidence);
      const messages = [{ role: 'user', content: 'Search for RFC 9110.' }];
      const search = { type: 'web_search' };
      const declarations = [
        ['openai.responses', 'responses.create', { input: messages[0]!.content, tools: [search] }],
        ['openai.chat-completions', 'chat.completions.create', { messages, web_search_options: {} }],
        ['anthropic.messages', 'messages.create', { messages, max_tokens: 1024, tools: [{ type: 'web_search_20250305', name: 'web_search' }] }],
      ] as const;
      const groups = declarations.map(([client]) => {
        const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false && row.clientDialectId === client
          && row.deploymentIds.includes(member.deploymentId) && singleWireOperation<CompiledGroupOperation>(row).fidelityAdmission.degradationDecisions
            .some((rule: any) => rule.clientDialectId === client && rule.degradationId === 'translate-hosted-web-search'));
        assert.ok(group, `a searchable Group for ${client}`);
        return group;
      });
      const request = { model: groups[0].publicModelId, input: messages[0]!.content };
      const upstreamBody = { tools: [{ type: 'deepseek_web_search' }] };
      return {
        authority: retainAuthorityClosure(source, groups.map((group) => group.groupId)),
        cases: [
          ...declarations.map(([client, operation, body], index) => ({
            name: `automatic live search from ${client}`, cell, operation, ...pin,
            input: { ...body, model: groups[index].publicModelId }, accepted: true, fixtures: [reply], upstreamBody,
            checkGateway: ({ results }: ReferenceRun) => {
              const result = results[0] as any;
              if (client === 'anthropic.messages') {
                const [call, found, answer] = result.content;
                assert.equal(call.type, 'server_tool_use');
                assert.equal(found.type, 'web_search_tool_result');
                assert.equal(found.tool_use_id, call.id);
                assert.equal(found.content[0].url, url);
                assert.equal(answer.citations[0].url, url);
              } else if (client === 'openai.responses') {
                assert.equal(result.output[0].status, 'completed');
                assert.equal(result.output[0].action.query, query);
                assert.equal(result.output[1].content[0].annotations[0].url, url);
              } else {
                assert.equal(result.choices[0].message.annotations[0].url_citation.url, url);
              }
            },
          })),
          { name: 'no declaration sends no search', cell, operation: 'responses.create', ...pin,
            input: request, accepted: true, fixtures: [nativeFixture(cell, false)],
            checkGateway: ({ upstream }: ReferenceRun) => assert.equal((upstream[0]!.body as any).tools, undefined) },
          { name: 'cached search explicitly translated to live', cell, operation: 'responses.create', ...pin,
            input: { ...request, tools: [{ ...search, external_web_access: false }] }, accepted: true, fixtures: [reply], upstreamBody },
          { name: 'strict domain restriction refuses before transport', cell, operation: 'responses.create', ...pin,
            fidelity: 'strict', nativeHeaders: { ...pin.nativeHeaders, 'x-tokedex-fidelity-policy': 'strict' },
            input: { ...request, tools: [{ ...search, filters: { allowed_domains: ['example.org'] } }] }, accepted: false, calls: 0, fixtures: [], errorStatus: 422 },
          { name: 'unsupported none refuses before transport', cell, operation: 'responses.create', ...pin,
            input: { ...request, tools: [search], tool_choice: 'none' }, accepted: false, calls: 0, fixtures: [], errorStatus: 422 },
        ],
      };
    },
  },
  {
    family: 'cached-web-search', modes: ['embedded', 'gateway-client'],
    test: 'native Responses preserves automatic cached search and stateless search history without admitting live or preview search',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const group = source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false && row.deploymentIds.length === 1
        && row.clientDialectId === 'openai.responses' && singleWireOperation<any>(row).providerDialectId === 'openai.responses'
        && deployments.get(row.deploymentIds[0]).providerId === 'openai'
        && row.capabilities.includes('tools.cached-web-search') && !row.capabilities.includes('tools.web-search')
        && row.capabilities.includes('tools.function-roundtrip'));
      assert.ok(group, 'a reviewed native OpenAI Responses Group with cached search only');
      const cell = { dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: deployments.get(group.deploymentIds[0]).upstreamModelId };
      const policy = (fidelity: string) => ({ fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } });
      const user = { type: 'message', role: 'user', content: 'Find the example.' };
      const request = { model: group.publicModelId, input: [user], store: false };
      const cached = { type: 'web_search', external_web_access: false };
      const tools = [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }, cached];
      const call = { type: 'web_search_call', id: 'ws_fixture', status: 'completed', action: { type: 'search', query: 'example' } };
      const answer = nativeFixture(cell, false);
      answer.json.output.unshift(call);
      const history = [user, ...answer.json.output, { type: 'message', role: 'user', content: 'Summarize it.' }];
      return {
        authority: retainAuthorityClosure(source, [group.groupId]),
        cases: [
          { name: 'automatic cached search alongside a function', cell, operation: 'responses.stream', ...policy('best_effort'),
            input: { ...request, tools, tool_choice: 'auto' }, accepted: true, fixtures: [nativeFixture(cell, true)],
            upstreamBody: { tools, tool_choice: 'auto' } },
          { name: 'strict cached search and replay without a current declaration', cell, ...policy('strict'), accepted: true, calls: 2,
            steps: [
              { operation: 'responses.create', input: { ...request, tools: [cached] } },
              { operation: 'responses.create', input: { ...request, input: history } },
            ],
            fixtures: [answer, nativeFixture(cell, false)], upstreamBody: { tools: [cached] },
            checkGateway: ({ upstream, results }: ReferenceRun) => {
              assert.deepEqual((results[0] as any).output[0], call);
              assert.deepEqual((upstream[1]!.body as any).input[1], call);
            } },
          ...['strict', 'best_effort'].map((fidelity) => ({
            name: `none retains the declaration on an automatic-only route at ${fidelity}`,
            cell, operation: 'responses.stream', ...policy(fidelity),
            input: { ...request, tools, tool_choice: 'none' }, accepted: false, calls: 0, fixtures: [], errorStatus: 422,
          })),
          ...['strict', 'best_effort'].flatMap((fidelity) => [
            { name: 'live', tool: { type: 'web_search', external_web_access: true } },
            { name: 'access omitted', tool: { type: 'web_search' } },
            { name: 'preview', tool: { type: 'web_search_preview', external_web_access: false } },
          ].map(({ name, tool }) => ({
            name: `${name} at ${fidelity}`, cell, operation: 'responses.create', ...policy(fidelity),
            input: { ...request, tools: [tool], tool_choice: 'auto' }, accepted: false, calls: 0, fixtures: [], errorStatus: 422,
          }))),
        ],
      };
    },
  },
  {
    family: 'tool-namespace-flatten', modes: ['embedded', 'gateway-client'],
    test: 'a Responses tool namespace reaches a Chat target as prefixed function tools at best effort, reported, is refused under strict, and reaches native Responses unchanged',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const flattens = (group: any) => singleWireOperation<any>(group).fidelityAdmission.degradationDecisions
        .some((decision: any) => decision.clientDialectId === 'openai.responses' && decision.when.semanticFeatureId === 'operational.tool-namespace');
      const single = (row: any) => row.enabled && row.addressable !== false && row.deploymentIds.length === 1 && row.clientDialectId === 'openai.responses';
      const chat = source.deploymentGroups.find((row: any) => single(row) && singleWireOperation<any>(row).providerDialectId === 'openai.chat-completions' && flattens(row));
      assert.ok(chat, 'a reviewed Responses Group on a Chat member that flattens a tool namespace');
      const native = source.deploymentGroups.find((row: any) => single(row) && singleWireOperation<any>(row).providerDialectId === 'openai.responses'
        && deployments.get(row.deploymentIds[0]).providerId === 'openai' && row.capabilities.includes('tools.namespace') && !flattens(row));
      assert.ok(native, 'a reviewed native OpenAI Responses Group that binds tool namespaces');
      const cellOf = (group: any) => ({ dialect: singleWireOperation<any>(group).providerDialectId, upstreamModelId: deployments.get(group.deploymentIds[0]).upstreamModelId });
      const policy = (fidelity: string) => ({ fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } });
      // Codex groups its tools in a namespace.
      const parameters = { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] };
      const namespace = { type: 'namespace', name: 'fixture_tools', description: 'Fixture tools', tools: [
        { type: 'function', name: 'lookup', description: 'Look a key up', parameters },
        { type: 'function', name: 'search', parameters },
      ] };
      const request = (group: any, input: unknown = 'Look the key up.') => ({ model: group.publicModelId, input, store: false, max_output_tokens: 64, tools: [namespace] });
      // Codex's second turn replays its call by namespace and name.
      const replayed = [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Look the key up.' }] },
        { type: 'function_call', call_id: 'call_fixture', namespace: 'fixture_tools', name: 'lookup', arguments: '{"key":"value"}' },
        { type: 'function_call_output', call_id: 'call_fixture', output: 'found' },
      ];
      const code = 'provider.degradation.openai.tool_namespace_flattened';
      const flattened = (calls: readonly string[] = []) => ({ golden }: ReferenceRun) => {
        const { outcome, upstream } = golden as any;
        assert.deepEqual(outcome.result['x-tokedex-fidelity-v1'].degradations.map((item: any) => [item.code, item.path]), [[code, '$.tools']]);
        const sent = upstream[0].body;
        assert.deepEqual(sent.tools.map((tool: any) => [tool.type, tool.function.name, tool.function.description ?? null]),
          [['function', 'fixture_tools__lookup', 'Look a key up'], ['function', 'fixture_tools__search', null]]);
        assert.deepEqual(sent.messages.flatMap((message: any) => message.tool_calls ?? []).map((call: any) => call.function.name), calls);
      };
      const chatCell = cellOf(chat);
      const nativeCell = cellOf(native);
      return {
        authority: retainAuthorityClosure(source, [chat.groupId, native.groupId]),
        cases: [
          { name: 'Chat target at best effort', cell: chatCell, operation: 'responses.create', input: request(chat), ...policy('best_effort'),
            accepted: true, fixtures: [nativeFixture(chatCell, false)], checkGateway: flattened() },
          { name: 'Chat target at best effort streamed', cell: chatCell, operation: 'responses.stream', input: request(chat), ...policy('best_effort'),
            accepted: true, fixtures: [nativeFixture(chatCell, true)] },
          { name: 'Chat target replaying a namespaced call', cell: chatCell, operation: 'responses.create', input: request(chat, replayed), ...policy('best_effort'),
            accepted: true, fixtures: [nativeFixture(chatCell, false)], checkGateway: flattened(['fixture_tools__lookup']) },
          { name: 'Chat target under strict', cell: chatCell, operation: 'responses.create', input: request(chat), ...policy('strict'),
            accepted: false, calls: 0, fixtures: [], errorStatus: 422,
            // The tool-requires-best-effort refusal, naming the caller's tool.
            checkGateway: ({ golden }: ReferenceRun) => assert.match((golden.outcome as any).error.message, /^tools\[0\] of type "namespace" is served by this model only at best effort/u) },
          { name: 'native Responses under strict', cell: nativeCell, operation: 'responses.create', input: request(native), ...policy('strict'),
            accepted: true, fixtures: [nativeFixture(nativeCell, false)],
            checkGateway: ({ golden }: ReferenceRun) => {
              const { outcome, upstream } = golden as any;
              assert.deepEqual(upstream[0].body.tools, [namespace]);
              assert.equal(outcome.result['x-tokedex-fidelity-v1'], undefined);
            } },
        ],
      };
    },
  },
  {
    family: 'chat-stream-call-index-reuse', modes: ['embedded', 'gateway-client'],
    test: 'a Chat stream that sends each whole tool call at index 0 under its own id yields one call per id',
    build: () => {
      const source = installed();
      const deployments = deploymentsOf(source);
      const chat = 'openai.chat-completions';
      const alone = (dialect: string, deploymentId: string) => source.deploymentGroups.find((row: any) => row.enabled && row.addressable !== false
        && row.clientDialectId === dialect && singleWireOperation<any>(row).providerDialectId === chat && row.deploymentIds.length === 1 && row.deploymentIds[0] === deploymentId);
      const plainHost = (deployment: any) => {
        const host = openAiCompatibleHost(deployment.providerId);
        return host !== undefined && host.objectCallArguments !== true;
      };
      const member = [...deployments.values()].find((deployment: any) => plainHost(deployment)
        && alone('openai.responses', deployment.deploymentId) && alone(chat, deployment.deploymentId));
      assert.ok(member, 'a Chat member served alone to Responses and Chat');
      const responses = alone('openai.responses', member.deploymentId);
      const completions = alone(chat, member.deploymentId);
      const cell = { dialect: chat, upstreamModelId: member.upstreamModelId };
      const policy = { fidelity: 'strict', nativeHeaders: { 'x-tokedex-fidelity-policy': 'strict' } };
      const schema = { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] };
      const base = { id: 'upstream-fixture', object: 'chat.completion.chunk', created: 1, model: member.upstreamModelId };
      const chunk = (delta: unknown, finish: string | null = null) => `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      const call = (id: string, name: string) => ({ index: 0, id, type: 'function', function: { name, arguments: '{"value":"' + name + '"}' } });
      // Two whole calls, both at index 0 under their own ids, as some hosts stream them.
      const fixture = { text: chunk({ role: 'assistant', content: 'Writing, then running.' }) + chunk({ tool_calls: [call('call_write', 'write')] })
        + chunk({ tool_calls: [call('call_run', 'run')] }) + chunk({}, 'tool_calls')
        + `data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\n` + 'data: [DONE]\n\n' };
      // Text after a call, as some models write it, keeps its place in a stream.
      const trailing = { text: chunk({ role: 'assistant', content: 'Writing.' }) + chunk({ tool_calls: [call('call_write', 'write')] })
        + chunk({ content: 'Now running.' }) + chunk({ tool_calls: [{ ...call('call_run', 'run'), index: 1 }] }) + chunk({}, 'tool_calls')
        + `data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\n` + 'data: [DONE]\n\n' };
      // A call's last fragment numbered one too high, beside text deltas that each carry an empty call list.
      const misnumbered = { text: chunk({ role: 'assistant', content: 'Writing, ', tool_calls: [] }) + chunk({ content: 'then running.', tool_calls: [] })
        + chunk({ tool_calls: [call('call_write', 'write')] }) + chunk({ tool_calls: [{ ...call('call_run', 'run'), index: 1, function: { name: 'run', arguments: '{"value":' } }] })
        + chunk({ tool_calls: [{ index: 2, function: { arguments: '"run"}' } }] }, 'tool_calls')
        + `data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\n` + 'data: [DONE]\n\n' };
      // Plain reasoning after text, as a host may send it, keeps its place in a stream.
      const musing = { text: chunk({ role: 'assistant', content: 'Writing.' }) + chunk({ reasoning_content: 'thought' }) + chunk({ tool_calls: [call('call_write', 'write')] })
        + chunk({ tool_calls: [{ ...call('call_run', 'run'), index: 1 }] }) + chunk({}, 'tool_calls')
        + `data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\n` + 'data: [DONE]\n\n' };
      const bothCalls = ({ golden }: ReferenceRun) => assert.match(JSON.stringify(golden), /call_write[\s\S]*call_run/u);
      const chatInput = { model: completions.publicModelId, max_completion_tokens: 256, messages: [{ role: 'user', content: 'Write then run.' }],
        tools: ['write', 'run'].map((name) => ({ type: 'function', function: { name, parameters: schema } })) };
      return {
        authority: retainAuthorityClosure(source, [responses.groupId, completions.groupId]),
        cases: [
          { name: 'Responses stream', cell, operation: 'responses.stream', ...policy, accepted: true, fixtures: [fixture], checkGateway: bothCalls,
            input: { model: responses.publicModelId, max_output_tokens: 256, store: false, input: 'Write then run.',
              tools: ['write', 'run'].map((name) => ({ type: 'function', name, parameters: schema })) } },
          { name: 'Chat stream', cell, operation: 'chat.completions.stream', ...policy, accepted: true, fixtures: [fixture], checkGateway: bothCalls,
            input: chatInput },
          { name: 'Responses stream with a misnumbered fragment', cell, operation: 'responses.stream', ...policy, accepted: true, fixtures: [misnumbered], checkGateway: bothCalls,
            input: { model: responses.publicModelId, max_output_tokens: 256, store: false, input: 'Write then run.',
              tools: ['write', 'run'].map((name) => ({ type: 'function', name, parameters: schema })) } },
          { name: 'Chat stream with a misnumbered fragment', cell, operation: 'chat.completions.stream', ...policy, accepted: true, fixtures: [misnumbered], checkGateway: bothCalls, input: chatInput },
          { name: 'Chat stream with reasoning after text', cell, operation: 'chat.completions.stream', ...policy, accepted: true, fixtures: [musing], checkGateway: bothCalls, input: chatInput },
          { name: 'Chat stream with text after a call', cell, operation: 'chat.completions.stream', ...policy, accepted: true, fixtures: [trailing], checkGateway: bothCalls, input: chatInput },
        ],
      };
    },
  },
  {
    family: 'attachment', modes: ['embedded', 'gateway-client'],
    test: 'Rust returns the complete buffered Gemini attachment in both modes',
    build: ({ authority, geminiCell }) => {
      const fixture = nativeFixture(geminiCell, false);
      fixture.json.candidates[0].content.parts = [{ inlineData: { mimeType: 'application/octet-stream', data: { $repeat: 'AAEC', count: 4 * 1024 * 1024 } } }];
      return {
        authority,
        cases: [{ name: '16 MiB buffered attachment', cell: geminiCell, operation: 'generate_content.create', accepted: true,
          input: { model: geminiCell.model, contents: [{ role: 'user', parts: [{ text: 'Return the attachment.' }] }] }, fixtures: [fixture] }],
      };
    },
  },
];
