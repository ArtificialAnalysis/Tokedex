// `node:sqlite` for every embedded store: the observability store, and the
// access store and spend ledger User Management opens beside it.
//
// node:sqlite emits an `ExperimentalWarning` on load in 22.x; we suppress ONLY
// that one warning, and ONLY around the module load, via a scoped
// `process.emitWarning` filter that is restored immediately (NOT a global
// monkeypatch). Operators running the bin can equivalently pass
// `--disable-warning=ExperimentalWarning`. It is loaded lazily, so a gateway
// that opens no embedded store never loads the module.

import type { DatabaseSync } from 'node:sqlite';

// Load node:sqlite with the ExperimentalWarning suppressed around JUST the
// import. Scoped, restored in `finally` — not a process-wide monkeypatch.
export async function loadDatabaseSync(): Promise<typeof DatabaseSync> {
  const original = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]): void => {
    const type =
      typeof rest[0] === 'string'
        ? rest[0]
        : typeof rest[0] === 'object' && rest[0] !== null
          ? (rest[0] as { type?: string }).type
          : typeof warning === 'object'
            ? warning.name
            : undefined;
    const message = typeof warning === 'object' ? warning.message : warning;
    if (type === 'ExperimentalWarning' && /SQLite/i.test(message)) return; // swallow only this one
    (original as (w: string | Error, ...r: unknown[]) => void)(warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    const mod = await import('node:sqlite');
    return mod.DatabaseSync;
  } finally {
    process.emitWarning = original;
  }
}
