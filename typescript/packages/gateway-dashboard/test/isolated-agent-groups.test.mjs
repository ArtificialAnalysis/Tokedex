import { inject, test } from 'vitest';
import { isolatedAgentCells } from './agent-client-groups.mjs';
import { runAgentProof } from './agent-client-strict-proof.mjs';

const shard = inject('shard');
const workers = inject('workers');
for (const [index, cell] of isolatedAgentCells().entries()) {
  if (index % workers === shard) test.concurrent(cell.id, context => runAgentProof(cell.agent, context, cell));
}
