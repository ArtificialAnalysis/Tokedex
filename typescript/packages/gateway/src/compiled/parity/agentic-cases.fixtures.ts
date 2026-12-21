// The agentic family: real tool-loop conversations, recorded from providers
// by scripts/sdk-runtime/agentic-record.mjs, one case per turn in every API
// format the model is served on, buffered and streamed. A turn's request
// carries the whole conversation so far as a caller of that format sends it
// (tool calls, tool results and errors, reasoning and its signatures), and its
// upstream is the provider's recorded answer. A handoff case is a turn of a
// conversation handed between the hosts of one model: it is pinned to its
// host and carries the earlier hosts' signed thinking. An ordered case is a
// turn of a conversation on a model several providers serve, unpinned, in the
// catalogue's order or a caller's (x-tokedex-provider-order); it replays with
// the Group's members in the order they were recorded in, and has no case once
// the Group's members differ from those it was recorded with.
/* eslint-disable @typescript-eslint/no-explicit-any -- recordings are plain JSON */
import { readFileSync } from 'node:fs';

import { sealArtifact } from '@tokedex/provider-configuration';

import type { ParityCase, ParityStep, UpstreamExchange } from '../../../../sdk/src/parity.fixtures.js';
import { fixtureCredentials, retainAuthorityClosure, type Authority } from './authority.fixtures.js';
import { qualificationAuthority } from './catalogue.fixtures.js';
import { FIXTURE_PROVIDER_KEY, generatedClocks, slug } from './corpus.fixtures.js';
import { PARITY_OWNER_KEY } from './gateway.fixtures.js';

const RECORDINGS = new URL('./agentic.recordings.v1.json', import.meta.url);
const readRecordings = (): readonly any[] => (JSON.parse(readFileSync(RECORDINGS, 'utf8')) as { recordings: any[] }).recordings;
const TEST = 'recorded agentic conversations match the gateway in every API format their model is served on';
const RESOURCES: Record<string, string> = {
  'openai.responses': 'responses', 'openai.chat-completions': 'chat.completions', 'anthropic.messages': 'messages', 'google.generate-content': 'generate_content',
};

/** Whether a Group still has the members an ordered recording was recorded with, in any order. */
const sameMembers = (deploymentIds: readonly string[], recorded: readonly string[]): boolean =>
  JSON.stringify([...deploymentIds].sort()) === JSON.stringify([...recorded].sort());

/** A Group's closure with its members in a recorded order, as an operator's order would put them. */
function recordedOrder(authority: Authority, groupId: string, deploymentIds: readonly string[]): Authority {
  const { revision: _revision, contentDigest: _digest, ...fields } = authority as any;
  const deploymentGroups = fields.deploymentGroups.map((group: any) => group.groupId === groupId
    ? { ...group, deploymentIds: [...deploymentIds] }
    : group);
  return retainAuthorityClosure(sealArtifact('compiled-provider-configuration.v1', { ...fields, deploymentGroups }) as Authority, [groupId]);
}

/**
 * A recorded turn's pin and order, as a step states them: the SDK options, and
 * the headers curl sends for them. A turn may carry both, so both headers go.
 */
export function routingStep(pin: readonly string[] | undefined, order: readonly string[] | undefined): Pick<ParityStep, 'providers' | 'providerOrder' | 'headers'> {
  if (pin === undefined && order === undefined) return {};
  return {
    ...(pin === undefined ? {} : { providers: pin }),
    ...(order === undefined ? {} : { providerOrder: order }),
    headers: {
      ...(pin === undefined ? {} : { 'x-tokedex-provider': pin.join(', ') }),
      ...(order === undefined ? {} : { 'x-tokedex-provider-order': order.join(', ') }),
    },
  };
}

/**
 * The family's authorities (one per serving Group, and one per ordered
 * scenario on each Group it replays on) and cases: from the committed
 * recordings on the qualification authority, unless a test passes its own.
 */
export function agenticCases({ recordings = readRecordings(), authority = qualificationAuthority().authority }: {
  readonly recordings?: readonly any[]; readonly authority?: Authority;
} = {}): { readonly authorities: ReadonlyMap<string, Authority>; readonly cases: readonly ParityCase[] } {
  const authorities = new Map<string, Authority>();
  const cases: ParityCase[] = [];
  for (const recording of recordings) {
    for (const format of recording.formats) {
      // A Group the catalogue no longer serves the recorded deployment through has no cases.
      const group = authority.deploymentGroups.find((candidate: any) => candidate.groupId === format.groupId);
      if (group === undefined || !group.enabled || !group.deploymentIds.includes(recording.deploymentId)) continue;
      // An ordered recording replays in the member order it was recorded in, whatever the catalogue's order is now,
      // and only on a Group with the members it was recorded with, as agentic-record.mjs derives it. Each ordered
      // scenario has an authority of its own on the Group, since the other may have been recorded in another order.
      if (recording.groupOrder !== undefined && !sameMembers(group.deploymentIds, recording.groupOrder)) continue;
      const name = recording.groupOrder === undefined ? `agentic-${slug(format.groupId)}` : `agentic-${slug(format.groupId)}-${slug(recording.scenario)}-recorded-order`;
      if (!authorities.has(name)) {
        authorities.set(name, recording.groupOrder === undefined ? retainAuthorityClosure(authority, [format.groupId]) : recordedOrder(authority, format.groupId, recording.groupOrder));
      }
      const closure = authorities.get(name)!;
      const credentials = fixtureCredentials(closure, FIXTURE_PROVIDER_KEY);
      const resource = RESOURCES[format.clientDialect];
      const base = recording.scenario === 'handoff'
        ? `agentic/handoff/${slug(group.publicModelId)}`
        : `agentic/${recording.scenario}/${slug(recording.providerId)}/${slug(recording.deploymentId)}/${slug(resource!)}`;
      for (const [index, turn] of format.turns.entries()) {
        const answers = recording.answers[index] ?? {};
        for (const streamed of [false, true]) {
          const outcome = streamed ? turn.streamed : turn;
          const answer: UpstreamExchange | undefined = streamed ? answers.streamed : answers.buffered;
          // A streamed turn exists only where the recording has the provider's streamed answer, or a refusal before any.
          if (outcome === undefined || (outcome.dispatches > 0 && answer === undefined)) continue;
          const pin = turn.providers as string[] | undefined;
          const order = turn.providerOrder as string[] | undefined;
          cases.push({
            schemaVersion: 'parity-case.v1',
            id: `${base}/${streamed ? 'stream' : 'create'}-turn-${index + 1}`,
            source: `${TEST} > ${recording.id} ${format.clientDialect} turn ${index + 1}${streamed ? ' streamed' : ''}`,
            authority: name,
            credentials,
            router: { ownerKey: PARITY_OWNER_KEY },
            steps: [{
              operation: `${resource}.${streamed ? 'stream' : 'create'}`, body: turn.body, ...routingStep(pin, order),
            }],
            upstream: outcome.dispatches > 0 && answer !== undefined ? [answer] : [],
            expect: { accepted: outcome.accepted, dispatches: outcome.dispatches },
            generatedClocks: generatedClocks(recording.dialect, answer === undefined ? [] : [answer]),
            modes: ['embedded', 'gateway-client'],
          });
        }
      }
    }
  }
  // A follow-up only the gateway that served the turn before can take: both turns on one gateway.
  for (const recording of recordings) {
    for (const format of recording.formats) {
      const session = format.session;
      const group = session === undefined ? undefined : authority.deploymentGroups.find((candidate: any) => candidate.groupId === format.groupId);
      if (group === undefined || !group.enabled || !group.deploymentIds.includes(recording.deploymentId)) continue;
      const name = `agentic-${slug(format.groupId)}`;
      if (!authorities.has(name)) authorities.set(name, retainAuthorityClosure(authority, [format.groupId]));
      const closure = authorities.get(name)!;
      const resource = RESOURCES[format.clientDialect]!;
      const pin = session.providers as string[] | undefined;
      const upstream = (recording.answers as any[]).slice(0, session.dispatches).map((answer) => answer.buffered as UpstreamExchange);
      cases.push({
        schemaVersion: 'parity-case.v1',
        id: `agentic/${recording.scenario}/${slug(recording.providerId)}/${slug(recording.deploymentId)}/${slug(resource)}/create-session`,
        source: `${TEST} > ${recording.id} ${format.clientDialect} on one gateway`,
        authority: name,
        credentials: fixtureCredentials(closure, FIXTURE_PROVIDER_KEY),
        router: { ownerKey: PARITY_OWNER_KEY },
        steps: (session.steps as any[]).map((body) => ({ operation: `${resource}.create`, body, ...routingStep(pin, undefined) })),
        upstream,
        expect: { accepted: session.accepted, dispatches: session.dispatches },
        generatedClocks: generatedClocks(recording.dialect, upstream),
        modes: ['embedded', 'gateway-client'],
      });
    }
  }
  // The stored loop: one case of several steps, each naming the previous response.
  for (const recording of recordings) {
    const stored = recording.stored;
    const group = stored === undefined ? undefined : authority.deploymentGroups.find((candidate: any) => candidate.groupId === stored.groupId);
    if (group === undefined || !group.enabled || !group.deploymentIds.includes(recording.deploymentId)) continue;
    const name = `agentic-${slug(stored.groupId)}`;
    if (!authorities.has(name)) authorities.set(name, retainAuthorityClosure(authority, [stored.groupId]));
    const closure = authorities.get(name)!;
    const pin = stored.providers as string[] | undefined;
    const upstream = (recording.answers as any[]).slice(0, stored.dispatches).map((answer) => answer.buffered as UpstreamExchange);
    cases.push({
      schemaVersion: 'parity-case.v1',
      id: `agentic/stored/${slug(recording.providerId)}/${slug(recording.deploymentId)}/responses-create`,
      source: `${TEST} > ${recording.id} stored on Responses`,
      authority: name,
      credentials: fixtureCredentials(closure, FIXTURE_PROVIDER_KEY),
      router: { ownerKey: PARITY_OWNER_KEY },
      steps: (stored.steps as any[]).map((body) => ({ operation: 'responses.create', body, ...routingStep(pin, undefined) })),
      upstream,
      expect: { accepted: stored.accepted, dispatches: stored.dispatches },
      generatedClocks: generatedClocks(recording.dialect, upstream),
      modes: ['embedded', 'gateway-client'],
    });
  }
  return { authorities, cases };
}
