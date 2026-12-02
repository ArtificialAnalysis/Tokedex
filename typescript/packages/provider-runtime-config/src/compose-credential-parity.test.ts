// Every credential the compiled seed names has to be forwardable, or its route
// ships configured and unservable — visible in the control plane, 404 or 401 on
// the data plane, with nothing saying why.
//
// This asserts the compose files against the seed rather than against a list,
// so adding a provider tenant fails here instead of silently shipping a dead
// route. It is the reason `GEMINI_API_KEY` was missing: the seed grew a third
// tenant and the compose files were only ever updated by hand.

import { PROVIDER_DESCRIPTORS } from '@tokedex/engine';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const seed = JSON.parse(
  readFileSync(new URL('../generated/provider-runtime.v1.json', import.meta.url), 'utf8'),
) as unknown;

/** Every `credential.name` anywhere in the seed. */
function seededCredentials(node: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(node)) {
    for (const item of node) seededCredentials(item, found);
    return found;
  }
  if (typeof node !== 'object' || node === null) return found;
  const record = node as Record<string, unknown>;
  const credential = record['credential'];
  if (typeof credential === 'object' && credential !== null) {
    const name = (credential as Record<string, unknown>)['name'];
    if (typeof name === 'string' && name.length > 0) found.add(name);
  }
  for (const value of Object.values(record)) seededCredentials(value, found);
  return found;
}

const read = (relative: string): string => readFileSync(`${repoRoot}${relative}`, 'utf8');

describe('compose credential parity', () => {
  const credentials = [...seededCredentials(seed)].sort();

  it('the seed names at least one credential', () => {
    assert.ok(credentials.length > 0, 'no provider credential found in the compiled seed');
  });

  for (const file of ['compose.yaml', 'compose.self-host.yaml']) {
    it(`${file} forwards every seeded credential`, () => {
      const contents = read(file);
      const missing = credentials.filter((name) => !new RegExp(`^\\s*-\\s*${name}(\\s*$|=)`, 'm').test(contents));
      assert.deepEqual(missing, [], `${file} does not forward: ${missing.join(', ')}`);
    });
  }

  // An ALIAS is only reachable if Compose forwards it. The gateway resolves
  // `GOOGLE_AI_API_KEY` for a `GEMINI_API_KEY` binding, but a bare name absent
  // from a Compose `environment:` list never enters the container at all — so a
  // declared alias that is not forwarded is a resolution path the deployment
  // cannot use, and the operator has to rename the variable by hand to find out.
  // Asserted against the descriptors rather than a list, for the same reason the
  // credentials above are: a new alias must fail here, not in someone's shell.
  const aliases = credentials.flatMap((name) =>
    Object.values(PROVIDER_DESCRIPTORS)
      .filter((descriptor) => descriptor.defaultEnvVar === name)
      .flatMap((descriptor) => [...(descriptor.defaultEnvVarAliases ?? [])]),
  );

  it('the descriptors declare at least one alias to check', () => {
    // Guards the loop below against passing vacuously if aliases ever move.
    assert.ok(aliases.length > 0, 'no declared env-var alias found for any seeded credential');
  });

  for (const file of ['compose.yaml', 'compose.self-host.yaml']) {
    it(`${file} forwards every declared alias of a seeded credential`, () => {
      const contents = read(file);
      const missing = aliases.filter((name) => !new RegExp(`^\\s*-\\s*${name}(\\s*$|=)`, 'm').test(contents));
      assert.deepEqual(missing, [], `${file} does not forward: ${missing.join(', ')}`);
    });
  }

  for (const file of ['.env.example', 'docker/.env.example', 'docker/.env.self-host.example']) {
    it(`${file} offers every seeded credential`, () => {
      const contents = read(file);
      const missing = credentials.filter((name) => !new RegExp(`^${name}=`, 'm').test(contents));
      assert.deepEqual(missing, [], `${file} does not offer: ${missing.join(', ')}`);
    });
  }
});
