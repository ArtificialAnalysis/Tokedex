// A conversation can hold what only some members of a Group take back: a
// search, a custom tool call, a provider's own reasoning, an instruction after
// the first turn. Best effort serves it on every member. One that takes it gets
// it as it was, another gets what it has a place for, and the report is the
// serving member's own, on the first attempt and after a failure. After a
// failure a turn moves to any of them, except to one that would lose sealed
// reasoning the first one could read.
import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import { resolveAuthProfile } from '@tokedex/provider-runtime-assets/trusted-composition';
import assert from 'node:assert/strict';

import { installedCatalogue, retainAuthorityClosure } from './authority.fixtures.js';
import type { DifferentialFamily } from './differential-cases.fixtures.js';
import type { ReferenceRun } from './gateway.fixtures.js';
import { nativeFixture, nativeResources } from './upstream.fixtures.js';

const RESPONSES = 'openai.responses';
const CHAT = 'openai.chat-completions';
const MESSAGES = 'anthropic.messages';
const POLICIES = ['strict', 'best_effort', undefined] as const;
const DELIVERIES = [['create', false], ['stream', true]] as const;
const SIGNATURE = 'U0lHTkVEQllUSEVGSVJTVA==';
const AS_TEXT = 'conversation_detail_omitted';
const user = (content: string): any => ({ role: 'user', content });

interface History {
  readonly client: string;
  /** Whether a member takes this history as it was, by its capabilities and reviewed losses, and its provider API. */
  readonly takes: (features: ReadonlySet<string>, dialect: string) => boolean;
  readonly turns: readonly any[];
  /** What a member that doesn't take it reports. */
  readonly loss: string;
  /** The tool the earlier turn used, declared again: this turn asks for it. */
  readonly tool?: any;
  /** The turn stays with the member that takes this when that one fails. */
  readonly stays?: true;
  /** The members that take this are on another provider API, and the Router asks them first whatever order the caller gives. */
  readonly askedFirst?: true;
}

const SEARCHES = (features: ReadonlySet<string>): boolean => features.has('tools.web-search') || features.has('operational.hosted-tool-access');

const HISTORIES: Readonly<Record<string, History>> = {
  "a Responses client's search": {
    client: RESPONSES, takes: SEARCHES, loss: AS_TEXT, tool: { type: 'web_search' },
    turns: [user('Search.'), { type: 'web_search_call', id: 'ws_first', status: 'completed', action: { type: 'search', query: 'ready' } },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Found it.' }] }, user('Go on.')],
  },
  "a Messages client's search": {
    client: MESSAGES, takes: SEARCHES, loss: AS_TEXT, tool: { type: 'web_search_20250305', name: 'web_search' },
    turns: [user('Search.'), { role: 'assistant', content: [{ type: 'server_tool_use', id: 'srvtoolu_first', name: 'web_search', input: { query: 'ready' } },
      { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_first', content: [{ type: 'web_search_result', url: 'https://example.com', title: 'Example', encrypted_content: SIGNATURE, page_age: '1 day' }] },
      { type: 'text', text: 'Found it.' }] }, user('Go on.')],
  },
  'a custom tool call': {
    client: CHAT, takes: (features) => features.has('operational.custom-tool'), loss: AS_TEXT, tool: { type: 'custom', custom: { name: 'patch' } },
    turns: [user('Patch it.'), { role: 'assistant', content: null, tool_calls: [{ id: 'call_first', type: 'custom', custom: { name: 'patch', input: 'ready' } }] },
      { role: 'tool', tool_call_id: 'call_first', content: 'patched' }, user('Go on.')],
  },
  'reasoning Claude signed': {
    client: RESPONSES, takes: (features) => features.has('reasoning.signed-state'), loss: 'foreign_reasoning_state_dropped', stays: true,
    turns: [user('Think.'), { type: 'reasoning', id: 'rs_first', summary: [{ type: 'summary_text', text: 'A first thought.' }], encrypted_content: `tokedex.anthropic-thinking.v1:${SIGNATURE}` },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Thought.' }] }, user('Go on.')],
  },
  'reasoning sent back as text': {
    client: CHAT, takes: (_features, dialect) => dialect === CHAT, loss: 'reasoning_echo_omitted', askedFirst: true,
    turns: [user('Think.'), { role: 'assistant', content: 'Thought.', reasoning_content: 'A first thought.' }, user('Go on.')],
  },
  'a later instruction': {
    client: CHAT, takes: (features) => !features.has('conversation.leading-system-message'), loss: 'non_leading_instruction_hoisted',
    turns: [user('Do it.'), { role: 'assistant', content: 'Done.' }, { role: 'system', content: 'Be brief.' }, user('Go on.')],
  },
};

const reports = (run: ReferenceRun): readonly string[] => ((JSON.parse((run.golden.exchanges as any[])[0].response.headers['x-tokedex-fidelity-v1'] ?? '{}').degradations ?? []) as readonly { readonly code: string }[])
  .map(({ code }) => code.split('.').at(-1)!);

function build(): ReturnType<DifferentialFamily['build']> {
  const { compiled: installed, registries } = installedCatalogue();
  const deployments = new Map<string, any>(installed.deployments.map((row: any) => [row.deploymentId, row]));
  const capabilityOf = new Map<string, string>(registries.behaviorContract.behaviorContracts.map((row: any) => [row.behaviorContractId, row.capabilityId]));
  const operationOf = (group: any, member: any): any => member.operations.find((row: any) => row.operationId === memberSlice<any>(group, member).operationId);
  const keyed = (group: any, member: any): boolean => member.enabled && member.slotResolverRefs === undefined && resolveAuthProfile(operationOf(group, member)).type === 'bearer';
  /** The first Group of a client API with two members that differ on `takes`, the one that takes it first. They share a provider API unless that is what differs. */
  const select = (history: string, { client, takes, askedFirst }: History): { group: any; taker: any; other: any } => {
    for (const group of installed.deploymentGroups) {
      if (!group.enabled || group.addressable === false || group.clientDialectId !== client) continue;
      const has = (member: any): boolean => {
        const { effectiveBehaviorBindings, fidelityAdmission } = operationOf(group, member);
        return takes(new Set([
          ...effectiveBehaviorBindings.map((row: any) => capabilityOf.get(row.behaviorContractId)!),
          ...fidelityAdmission.degradationDecisions.flatMap((row: any) => (row.clientDialectId === client ? [row.when.semanticFeatureId] : [])),
        ]), memberSlice<any>(group, member).providerDialectId);
      };
      const members = group.deploymentIds.map((id: string) => deployments.get(id)).filter((member: any) => keyed(group, member));
      for (const taker of members.filter(has)) {
        const other = members.find((member: any) => !has(member) && member.providerId !== taker.providerId && (memberSlice(group, member) === memberSlice(group, taker)) === (askedFirst === undefined));
        if (other !== undefined) return { group, taker, other };
      }
    }
    return assert.fail(`a ${client} Group with one member that takes ${history} and one that doesn't`);
  };
  const selected = new Set<string>();
  const cases: any[] = [];
  for (const [history, about] of Object.entries(HISTORIES)) {
    const { group, taker, other } = select(history, about);
    selected.add(group.groupId);
    const { client, turns, loss, tool, stays, askedFirst } = about;
    const input = { model: group.publicModelId, ...(client === MESSAGES ? { max_tokens: 64 } : {}), [client === RESPONSES ? 'input' : 'messages']: turns };
    const answer = (member: any, stream: boolean): any => nativeFixture({ dialect: memberSlice<any>(group, member).providerDialectId, upstreamModelId: member.upstreamModelId }, stream);
    const hosts = (run: ReferenceRun, expected: readonly any[]): void => {
      assert.deepEqual(run.upstream.map(({ url }) => new URL(url).origin), expected.map((member) => new URL(member.providerApiOrigin).origin));
    };
    for (const [delivery, stream] of DELIVERIES) {
      const operation = `${nativeResources[client]}.${delivery}`;
      const pinned = { providers: [other.providerId] };
      for (const fidelity of POLICIES) {
        const accepted = fidelity !== 'strict';
        cases.push({ name: `${history} on a member that lacks it ${fidelity ?? 'no policy'} ${delivery}`, operation, input, ...pinned, ...(fidelity === undefined ? {} : { fidelity }),
          nativeHeaders: { 'x-tokedex-provider': other.providerId, ...(fidelity === undefined ? {} : { 'x-tokedex-fidelity-policy': fidelity }) },
          accepted, calls: Number(accepted), fixtures: accepted ? [answer(other, stream)] : [],
          ...(accepted ? { checkGateway: (run: ReferenceRun) => { hosts(run, [other]); assert.ok(reports(run).includes(loss), reports(run).join()); } } : { errorStatus: 422 }) });
      }
      // The first member's key fails, and the turn moves on. What the first would have lost is no part of the report.
      const failure = { status: 401, json: { error: { message: 'fixture invalid key' } } };
      for (const [direction, order] of [['to a member that lacks it', [taker, other]], ...(askedFirst ? [] : [['to a member that takes it', [other, taker]] as const])] as const) {
        const providers = order.map(({ providerId }) => providerId);
        const moves = order[1] === taker || stays === undefined;
        cases.push({ name: `${history} ${moves ? 'moves' : 'never moves'} ${direction} after a failure ${delivery}`, operation, input, providers, providerOrder: providers,
          nativeHeaders: { 'x-tokedex-provider': providers.join(', '), 'x-tokedex-provider-order': providers.join(', ') },
          ...(moves ? { accepted: true, calls: 2, fixtures: [failure, answer(order[1], stream)],
            checkGateway: (run: ReferenceRun) => { hosts(run, order); assert.equal(reports(run).includes(loss), order[1] === other, reports(run).join()); } }
            : { accepted: false, calls: 1, fixtures: [failure], errorStatus: 502, checkGateway: (run: ReferenceRun) => { hosts(run, [taker]); } }) });
      }
      if (tool === undefined) continue;
      // A turn that offers the tool again asks for it, so a member without it is never sent the turn.
      cases.push({ name: `${history} with the tool still offered on a member that lacks it ${delivery}`, operation, input: { ...input, tools: [tool] }, ...pinned,
        nativeHeaders: { 'x-tokedex-provider': other.providerId }, accepted: false, calls: 0, fixtures: [], errorStatus: 422 });
    }
  }
  return { authority: retainAuthorityClosure(installed, [...selected]), cases };
}

export const EARLIER_TURN_FALLBACK_FAMILY: DifferentialFamily = {
  family: 'earlier-turn-fallback', modes: ['embedded', 'gateway-client'],
  test: "all SDK paths decide for each member of a Group what of a conversation's earlier turns it takes, and report what the serving member lost", build,
};
