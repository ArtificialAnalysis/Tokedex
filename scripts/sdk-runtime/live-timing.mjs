// Observe the upstream transport, before decoding or returning data to the SDK.
// The parent timestamps callbacks, including native consumer progress messages,
// on one monotonic clock. Only retain offsets, never payloads or HTTP fields.
export function transportClock(now = () => performance.now()) {
  const start = now();
  const offset = () => Math.round(now() - start);
  const events = new Map();
  function onTransport(phase, index) {
    if (phase === 'dispatch') events.set(index, { dispatchMs: offset() });
    const row = events.get(index);
    if (!row) return;
    if (phase === 'response') row.firstResponseMs ??= offset();
    if (phase === 'waiting') row.waitingSinceMs = offset();
    if (phase === 'progress') {
      row.lastProgressMs = offset();
      delete row.waitingSinceMs;
    }
    if (phase === 'interrupted') row.interruptedMs = offset();
    if (phase === 'complete') {
      row.completedMs = offset();
      delete row.waitingSinceMs;
    }
  }
  function finish(cell, sent, turn) {
    const elapsedMs = offset();
    // A credential exchange isn't evidence of a generation. Keep in-place
    // retries separate so a previous reply cannot explain the last timeout.
    const rows = [];
    for (const [index, request] of sent.entries()) {
      if (cell.tokenEndpoint && request.url === cell.tokenEndpoint) continue;
      const timing = events.get(index);
      const complete = timing?.completedMs !== undefined || request.nativeResponse?.complete === true;
      // Only the first ordered member is under test. A fallback is not
      // evidence for that provider.
      rows.push({ ...timing, complete, elapsedMs, turn, ...(!cell.order || !rows.length ? { provider: cell.providerId } : {}) });
    }
    if (rows.length) return rows;
    // A cancelled gateway can lose its return value. Callbacks alone can
    // locate a delay but cannot verify the destination or the request.
    const last = cell.tokenEndpoint ? undefined : [...events.values()].at(-1);
    return [{ ...last, complete: last?.completedMs !== undefined, elapsedMs, turn, provider: cell.providerId }];
  }
  return { onTransport, finish };
}

// Called only after the dispatch and its request contents have been checked.
// A connection attempt alone doesn't distinguish the network from the host.
// Even with headers, a recent chunk or a late start can leave the cause unclear.
export function recordTimeout(attempt, request, timeoutMs) {
  const row = attempt.transport.at(-1);
  row.phase = row.complete ? 'after-receipt'
    : row.dispatchMs === undefined ? (request ? 'unknown' : 'before-dispatch')
    : row.firstResponseMs === undefined ? 'awaiting-headers'
    : row.interruptedMs < timeoutMs ? 'after-interruption'
    : row.waitingSinceMs === undefined ? 'processing-body' : 'awaiting-body';
  attempt.timedOutAfterMs = row.elapsedMs;
  delete attempt.awaitingProvider;
  // Require a pending upstream read that alone consumed more time than
  // everything else combined, over a full deadline, on a validated 2xx.
  const status = request?.status ?? request?.nativeResponse?.status;
  if (row.phase === 'awaiting-body' && status >= 200 && status < 300
    && row.interruptedMs >= timeoutMs && row.interruptedMs - row.waitingSinceMs > row.elapsedMs / 2) {
    row.upstreamStall = true;
    attempt.awaitingProvider = true;
    attempt.warning = 'the upstream response stalled during a body read';
  }
}

export function describeTiming(row) {
  const time = (name, value) => value === undefined ? undefined : `${name} ${value} ms`;
  return [row.phase, time('dispatch', row.dispatchMs), time('headers', row.firstResponseMs),
    time('last data', row.lastProgressMs), time('read interrupted', row.interruptedMs),
    row.complete ? time('complete', row.completedMs) ?? 'complete' : 'incomplete',
    time('elapsed', row.elapsedMs)].filter(Boolean).join(', ');
}
