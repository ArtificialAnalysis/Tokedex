// One transaction on an embedded store's connection, for the access store and
// the spend ledger alike. A failure rolls back and re-raises the original
// error, not whatever the rollback itself threw.

import type { DatabaseSync } from 'node:sqlite';

export function sqliteTransaction<T>(db: DatabaseSync, mode: 'IMMEDIATE' | 'DEFERRED', run: (db: DatabaseSync) => T): T {
  db.exec(`BEGIN ${mode}`);
  try {
    const result = run(db);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The original failure is the actionable one.
    }
    throw error;
  }
}
