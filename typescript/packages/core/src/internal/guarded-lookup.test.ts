import assert from 'node:assert/strict';
import type { LookupAddress } from 'node:dns';
import { test } from 'vitest';
import { classifyAddress, guardedLookup, type LookupResolver } from './guarded-lookup.js';



const answering = (addresses: readonly string[]): LookupResolver => (_hostname, _options, callback) => {
  callback(null, addresses.map((address): LookupAddress => ({ address, family: address.includes(':') ? 6 : 4 })));
};

function looked(lookup: ReturnType<typeof guardedLookup>, options: object): Promise<{ error: unknown; result: unknown[] }> {
  return new Promise((resolve) => {
    (lookup as unknown as (hostname: string, options: object, callback: (...args: unknown[]) => void) => void)('name.test', options, (error, ...result) => resolve({ error, result }));
  });
}

const refusedUnlessPublic = (_hostname: string, addresses: readonly LookupAddress[]) => addresses.some(({ address }) => classifyAddress(address) !== 'public') ? new Error('refused') : undefined;

test('a guarded lookup answers both the single-address and the all-address form', async () => {
  const lookup = guardedLookup(refusedUnlessPublic, answering(['8.8.8.8', '2606:4700::1111']));
  assert.deepEqual(await looked(lookup, {}), { error: null, result: ['8.8.8.8', 4] });
  assert.deepEqual(await looked(lookup, { all: true }), { error: null, result: [[{ address: '8.8.8.8', family: 4 }, { address: '2606:4700::1111', family: 6 }]] });
});


test('an empty answer never connects, even when the refusal allows it', async () => {
  for (const options of [{}, { all: true }]) {
    const { error } = await looked(guardedLookup(() => undefined, answering([])), options);
    assert.equal((error as NodeJS.ErrnoException).code, 'ENOTFOUND');
  }
});

test('a resolver failure is passed on, and the address family is asked for only when named', async () => {
  const failure = Object.assign(new Error('no such name'), { code: 'ENOTFOUND' });
  const families: (number | undefined)[] = [];
  const failing: LookupResolver = (_hostname, options, callback) => {
    families.push(options.family);
    callback(failure, []);
  };
  const lookup = guardedLookup(() => undefined, failing);
  assert.equal((await looked(lookup, {})).error, failure);
  await looked(lookup, { family: 0 });
  await looked(lookup, { family: 6 });
  assert.deepEqual(families, [undefined, undefined, 6]);
});
