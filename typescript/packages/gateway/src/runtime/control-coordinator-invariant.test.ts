import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { createControlCoordinatorFromEnv } from '../control-plane/mutation-coordinator.js';


describe('standalone control coordinator invariant', () => {
  it('createControlCoordinatorFromEnv always returns a coordinator (every mode)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aa-coord-inv-'));
    const path = join(tmp, 'config.json');
    try {
      const def = createControlCoordinatorFromEnv({}, path);
      assert.equal(def.mode, 'local-required', 'default is the fail-closed mode');
      assert.notEqual(def.journal, undefined, 'default mode opens a journal');
      void def.close();

      const off = createControlCoordinatorFromEnv({ TOKEDEX_CONTROL_JOURNAL_MODE: 'off' }, path);
      assert.equal(off.mode, 'off');
      assert.equal(off.journal, undefined, 'off mode opens no journal…');
      assert.notEqual(off, undefined, '…but STILL returns a coordinator object (never undefined)');
      void off.close();

      const bestEffort = createControlCoordinatorFromEnv({ TOKEDEX_CONTROL_JOURNAL_MODE: 'local-best-effort' }, path);
      assert.equal(bestEffort.mode, 'local-best-effort');
      void bestEffort.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

});
