// The conformance suites import `node:test` and ship in this package's dist.
// Gateway, adapter and Worker tests load them by package name, which resolves
// to `dist/conformance/`. There the shared Vitest preset's `node:test` alias
// must still apply: otherwise the suite would run under node:test, unseen by
// Vitest. This file loads one suite that way and checks it registered here.
import { createInMemoryConfigStore } from '@tokedex/ports';
import { describeConfigStoreConformance } from '@tokedex/ports/conformance';
import { describe, expect, it, TestRunner } from 'vitest';

describeConfigStoreConformance('in-memory, from dist', async (codec) => createInMemoryConfigStore({ codec }));

describe('conformance suites loaded from dist', () => {
  it('register as Vitest suites of this file', () => {
    const suites = TestRunner.getCurrentTest()?.file.tasks.map((task) => task.name);
    expect(suites).toContain('config store conformance: in-memory, from dist');
  });
});
