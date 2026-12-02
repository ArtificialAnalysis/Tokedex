// Holds the embedded SQLite store and its read model to the in-memory
// reference, as the Postgres adapter is.
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { EMPTY_TRACE_FILTERS } from '@tokedex/ports';
import { conformanceCalls, describeObservabilityAttributionConformance, describeObservabilityConformance } from '@tokedex/ports/conformance';
import { createSqliteReadModel } from '../read-api/sqlite-read-model.js';
import { openObservabilityStore } from './sqlite-store.js';

async function sqliteBackend() {
  const store = await openObservabilityStore({ path: ':memory:' });
  return { write: store, read: createSqliteReadModel(store.db), close: async () => store.close() };
}

describeObservabilityConformance('sqlite', sqliteBackend);
describeObservabilityAttributionConformance('sqlite', sqliteBackend);

describe('sqlite sourced sessions', () => {
  it('lists none whose row another writer left disagreeing with its calls', async () => {
    const backend = await sqliteBackend();
    try {
      const session = (id: string) => ({ ...conformanceCalls()[0]!, requestId: `call-${id}`, trajectoryId: id, keyId: 'key_a', userId: 'usr_a', workspaceId: 'ws_a', principalKind: 'personal' as const, sessionSource: 'claude-code', clientTrajectoryId: id });
      await backend.write.recordBatch(['ses_kept', 'ses_project', 'ses_ended', 'ses_started', 'ses_status', 'ses_unowned'].map(session));
      // What a writer that does not settle a trace, such as an older gateway, leaves behind.
      const stale = { ses_project: "project_name = 'BOB_PRIVATE'", ses_ended: "ended_at = '2099-01-01T00:00:00.000Z'", ses_started: "started_at = '2000-01-01T00:00:00.000Z'", ses_status: "status = 'error'", ses_unowned: 'session_principal = NULL' };
      for (const [id, set] of Object.entries(stale)) backend.write.db.prepare(`UPDATE traces SET ${set} WHERE id = ?`).run(id);
      const listed = await backend.read.listTraces({ filters: { ...EMPTY_TRACE_FILTERS, sessions: 'sourced' }, after: null, limit: 10 });
      assert.deepEqual(listed.data.map((trace) => trace.id), ['ses_kept']);
    } finally {
      await backend.close();
    }
  });
});
