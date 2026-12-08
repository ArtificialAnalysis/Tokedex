// The table in operations.ts names, for each verb, the flag every input field
// becomes. These cases run the operations in process on the test catalogue and
// read the verb's own answer, so a field the table drops or a flag it
// misspells fails here.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, test } from 'vitest';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { runLocal } from '../compiled/built-cli.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import { createTestFileStore } from '../config/file-store.fixtures.js';
import { testEnv } from '../test-env.fixtures.js';
import { operationId, walkAdminCommands, type AdminCommand, type AdminOption } from './commands.js';

// These build their own arguments or take none: no flag map carries their input.
const WITHOUT_FLAG_MAP: ReadonlySet<string> = new Set(['migrate', 'master-key', 'catalogue', 'keys']);
const verbs = [...walkAdminCommands()].filter((command) => !WITHOUT_FLAG_MAP.has(command.path[0]!));
const ownOptions = (command: AdminCommand) => command.options.filter((option) => option.name !== 'store');
const titled = (commands: readonly AdminCommand[]) => commands.map((command) => [command.path.join(' '), command] as const);

/** The input field `runAdministration` gives an option: its name in camel case, and a body file's contents as `body`. */
function fieldOf(option: AdminOption): string {
  return option.name === 'body-file' ? 'body' : option.name.replace(/-([a-z])/gu, (_match: string, letter: string) => letter.toUpperCase());
}

describe('administration operations on an installed authority', () => {
  const installed = defaultTestAuthority();
  let home: string;
  let store: string;
  let env: Record<string, string>;
  const run = (command: AdminCommand, input: Readonly<Record<string, string | boolean>> = {}) =>
    runLocal(operationId(command), { store, ...input }, env, undefined, installed);

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gateway-operations-'));
    store = join(home, '.tokedex', 'config.json');
    env = testEnv({ HOME: home, TOKEDEX_OBSERVABILITY: 'off', TOKEDEX_KEK_DIR: join(home, 'kek') });
    await createTestFileStore(store, env, installed).createIfAbsent(initializeAdminState({
      config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', env) } },
    }, installed));
  });
  afterAll(() => { rmSync(home, { recursive: true, force: true }); });

  // An operation takes a field of the wrong kind, which the command line never
  // passes on: a value-taking flag with no value, a switch with one. The verb's
  // own parser refuses that flag by name, which shows the flag reached the verb
  // and is one it accepts. A dropped field is not refused for its flag, and a
  // misspelled flag is refused as unknown.
  test.each(titled(verbs.filter((command) => ownOptions(command).length > 0)))('%s receives every option as a flag it accepts', async (verb, command) => {
    const received: string[] = [];
    for (const option of ownOptions(command)) {
      const wrongKind = option.kind === 'boolean' ? 'synthetic' : true;
      const refusal = await run(command, { [fieldOf(option)]: wrongKind }).then(() => undefined, (error: Error) => error.message);
      const flag = refusal?.startsWith(`${verb}: Option '--`) ? /'--([a-z-]+)/u.exec(refusal)?.[1] : undefined;
      assert.ok(flag, `--${option.name} did not reach ${verb} as a flag it accepts: ${refusal ?? 'the operation succeeded'}`);
      received.push(flag);
    }
    assert.equal(new Set(received).size, received.length, `two options of ${verb} reach it as one flag: ${received.join(', ')}`);
  });

  test.each(titled(verbs.filter((command) => ownOptions(command).length === 0)))('%s runs with no option of its own', async (_verb, command) => {
    assert.deepEqual(Object.keys(await run(command)), command.fields.map((field) => field.name));
  });
});
