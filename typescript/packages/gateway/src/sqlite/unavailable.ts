// Telling "the file could not be used" apart from every other SQLite failure.
// The embedded access store and spend ledger answer the first with their
// ports' unavailable errors, which callers fail closed on (boot refuses; a
// budgeted request gets a 503), as the Postgres adapter does for a lost
// connection; anything else — a constraint, a refused amount, a bug —
// propagates as itself.

// Primary result codes, the low byte of node:sqlite's extended `errcode`:
// BUSY and LOCKED (another process held the write lock past `busy_timeout`),
// READONLY, IOERR, CORRUPT, FULL, CANTOPEN and NOTADB.
const UNAVAILABLE = new Set([5, 6, 8, 10, 11, 13, 14, 26]);

export function isSqliteUnavailable(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, errcode } = error as { code?: unknown; errcode?: unknown };
  return code === 'ERR_SQLITE_ERROR' && typeof errcode === 'number' && UNAVAILABLE.has(errcode & 0xff);
}

/** Run a store call, re-raising a file the store cannot use as the port's unavailable error. */
export function sqliteReachable<T>(run: () => T, unavailable: (cause: unknown) => Error): T {
  try {
    return run();
  } catch (error) {
    throw isSqliteUnavailable(error) ? unavailable(error) : error;
  }
}
