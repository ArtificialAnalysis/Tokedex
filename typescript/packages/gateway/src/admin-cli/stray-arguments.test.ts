// A word a command does not take is refused, never ignored and never repeated:
// a mistyped command must not run as another, and the word may be a key.
import { expect, test } from 'vitest';

import { ADMIN_COMMANDS, walkAdminCommands, type AdminNode } from './commands.js';
import { runAdministration } from './run.js';

const STRAY = 'obvious-fixture-secret-0123456789';

function* namespaces(node: AdminNode = ADMIN_COMMANDS): Generator<AdminNode> {
  if (node.kind === 'command') return;
  if (node.path.length > 0) yield node;
  for (const child of node.children) yield* namespaces(child);
}

async function run(argv: readonly string[]): Promise<{ readonly code: number; readonly printed: string }> {
  let printed = '';
  const write = (text: string): boolean => { printed += text; return true; };
  const code = await runAdministration(argv, { env: {}, stdin: { isTTY: false } as NodeJS.ReadStream, stdout: { write } as NodeJS.WriteStream, stderr: { write } as NodeJS.WriteStream });
  return { code, printed };
}

const named = [...walkAdminCommands(), ...namespaces()].map((node) => ({ words: node.path.join(' '), path: node.path, flags: node.kind === 'command' ? [[`--${STRAY}`], [`--unknown=${STRAY}`]] : [] }));

test.each(named)('$words refuses a stray word without repeating it', async ({ path, flags }) => {
  for (const argv of [[STRAY], [STRAY, '--json'], ...flags].map((added) => [...path, ...added])) {
    const { code, printed } = await run(argv);
    expect(code, argv.join(' ')).not.toBe(0);
    expect(printed, argv.join(' ')).not.toContain(STRAY);
    expect(printed).not.toBe('');
  }
});
