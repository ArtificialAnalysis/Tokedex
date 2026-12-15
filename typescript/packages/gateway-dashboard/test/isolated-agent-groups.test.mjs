import { inject, test } from 'vitest';
import { isolatedAgentCells } from './agent-client-groups.mjs';
import { mixedSearchMembers, verifyMemberSearch } from './agent-client-member-search.mjs';
import { runAgentProof } from './agent-client-strict-proof.mjs';

const shard = inject('shard');
const workers = inject('workers');
for (const [index, cell] of isolatedAgentCells().entries()) {
  if (index % workers === shard) test.concurrent(cell.id, context => runAgentProof(cell.agent, context, cell));
}

// The real client proves the Group. Also isolate each member where a
// search-capable fallback could otherwise hide an incompatible deployment.
for (const cell of mixedSearchMembers(shard, workers)) {
  test.concurrent(cell.id, () => verifyMemberSearch(cell));
}
