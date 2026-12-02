// Telling "the database could not be reached" apart from every other failure.
// The access store and the spend ledger answer the first with their ports'
// unavailable errors, which callers fail closed on (boot refuses; a budgeted
// request gets a 503); anything else — a conflict, a refused amount, a bug —
// propagates as itself.

// SQLSTATE class 08 is a connection exception; 57P01-57P03 are an admin or
// crash shutdown, or a server not yet accepting connections.
const SQLSTATE = /^(08|57P0[123])/;
const SOCKET = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'EAI_AGAIN']);

export function isConnectionFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && (SQLSTATE.test(code) || SOCKET.has(code))) return true;
  return /Connection terminated|timeout exceeded when trying to connect/i.test(error.message);
}

/** Run a store call, re-raising a connection failure as the port's unavailable error. */
export async function reachable<T>(run: () => Promise<T>, unavailable: (cause: unknown) => Error): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw isConnectionFailure(error) ? unavailable(error) : error;
  }
}
