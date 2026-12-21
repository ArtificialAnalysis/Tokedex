// A Group whose sealed projection does not bind the streaming lifecycle serves
// a buffered request but refuses a streamed one before dispatch, in every SDK.
/* eslint-disable @typescript-eslint/no-explicit-any -- authorities and cases are plain JSON */
import { sealArtifact } from '@tokedex/provider-configuration';

import type { Authority, NativeData } from './authority.fixtures.js';
import type { ExtraFamily } from './discovery-cases.fixtures.js';
import { nativeFixture } from './upstream.fixtures.js';

const chat = 'openai.chat-completions';
const UNSTREAMED = 'fixture-unstreamed-chat';

const unseal = ({ revision: _revision, contentDigest: _digest, ...value }: Record<string, unknown>) => value;

const chatCell = (cells: readonly any[]): any => cells.find((cell) => cell.clientDialect === chat && cell.dialect === chat);

/** The native authority plus a copy of the Chat cell's Group with its streaming lifecycle unbound. */
function unstreamed({ authority, cells }: NativeData): Authority {
  const cell = chatCell(cells);
  const streaming = new Set((authority.behaviorContractDefinitions as any[])
    .filter((row) => row.capabilityId === 'streaming.lifecycle').map((row) => row.behaviorContractId));
  const group = authority.deploymentGroups.find((row: any) => row.publicModelId === cell.model && row.clientDialectId === chat);
  const copy = {
    ...group, groupId: UNSTREAMED, publicModelId: UNSTREAMED,
    capabilities: group.capabilities.filter((capability: string) => capability !== 'streaming.lifecycle'),
    operations: [{ ...group.operations[0], effectiveBehaviorBindings: group.operations[0].effectiveBehaviorBindings.filter((binding: any) => !streaming.has(binding.behaviorContractId)) }],
  };
  return sealArtifact('compiled-provider-configuration.v1', { ...unseal(authority), deploymentGroups: [...authority.deploymentGroups, copy] } as never);
}

export const STREAMING_ADMISSION_FAMILY: ExtraFamily = {
  family: 'streaming-admission', modes: ['embedded', 'gateway-client'],
  test: 'a Group without the streaming lifecycle serves buffered requests and refuses streamed ones before dispatch',
  authority: { name: 'native-unstreamed', build: unstreamed },
  cases: ({ cells }: NativeData) => {
    const cell = chatCell(cells);
    const input = { model: UNSTREAMED, messages: [{ role: 'user', content: 'Reply ready.' }] };
    return [
      { name: 'Chat create on a Group without streaming', cell, operation: 'chat.completions.create', input, accepted: true, calls: 1, fixtures: [nativeFixture(cell, false)] },
      { name: 'Chat stream on a Group without streaming', cell, operation: 'chat.completions.stream', input, accepted: false, calls: 0, fixtures: [], errorStatus: 422 },
    ];
  },
};
