// A word a command does not take is refused, never ignored and never repeated:
// a mistyped command must not run as another, and the word may be a key.
import { expect, test } from 'vitest';

import { run } from './main.js';
import { publicCommands } from './schema.js';

const STRAY = 'obvious-fixture-secret-0123456789';

const commands = [...publicCommands()].map(({ node, path }) => ({
  words: ['tokedex', ...path].join(' '),
  path: node.operation === null ? path : [...path, ...node.arguments.map(() => 'fixture')],
  flags: node.operation === null ? [] : [[`--${STRAY}`], [`--unknown=${STRAY}`]],
}));

test.each(commands)('$words refuses a stray word without repeating it', async ({ path, flags }) => {
  for (const argv of [[STRAY], [STRAY, '--json'], ...flags].map((added) => [...path, ...added])) {
    let printed = '';
    const write = (text: string): void => { printed += text; };
    const code = await run(argv, { stdout: write, stderr: write }, {});
    expect(code, argv.join(' ')).not.toBe(0);
    expect(printed, argv.join(' ')).not.toContain(STRAY);
    expect(printed).not.toBe('');
  }
});
