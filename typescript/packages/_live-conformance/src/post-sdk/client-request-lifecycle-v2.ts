/**
 * Client/HTTP lifetime coordination only. The supplied request executor must
 * enter the existing run controller; this adapter never reserves or dispatches.
 * Public delivery completes inside that executor, before afterDelivery waits
 * for the next request or the independently observed client turn terminal.
 */
type Outcome = 'continue' | 'passed';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  // Signals may fail before their owning HTTP/client task reaches its await.
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

export function createClientRequestLifecycleV2<RequestValue>(input: {
  readonly signal: AbortSignal;
  readonly executeRequest: (request: RequestValue, context: {
    readonly signal: AbortSignal;
    readonly afterDelivery: () => Promise<Outcome>;
  }) => Promise<void>;
}) {
  const abort = new AbortController();
  type Entry = { request: RequestValue; done: ReturnType<typeof deferred<void>> };
  type Turn = { number: number; validate: () => void; done: ReturnType<typeof deferred<void>> };
  type Active = { entry: Entry; delivered: boolean; wake: ReturnType<typeof deferred<void>>; outcome?: Outcome; turn?: Turn };
  let active: Active | undefined;
  let pending: Entry | undefined;
  let completedTurns = 0;
  let complete = false;
  let failed = false;

  const fail = (): void => {
    if (failed || complete) return;
    failed = true;
    input.signal.removeEventListener('abort', fail);
    abort.abort();
    const error = new Error('client request lifetime failed');
    active?.wake.reject(error);
    active?.turn?.done.reject(error);
    pending?.done.reject(error);
    pending = undefined;
  };
  input.signal.addEventListener('abort', fail, { once: true });
  if (input.signal.aborted) fail();

  const pump = async (entry: Entry): Promise<void> => {
    const invocation: Active = { entry, delivered: false, wake: deferred<void>() };
    active = invocation;
    try {
      await input.executeRequest(entry.request, {
        signal: abort.signal,
        afterDelivery: async () => {
          if (active !== invocation || failed || invocation.delivered)
            throw new Error('client delivery callback is not active');
          invocation.delivered = true;
          if (pending === undefined && invocation.turn === undefined) await invocation.wake.promise;
          if (active !== invocation || failed) throw new Error('client request lifetime failed');
          if (invocation.turn !== undefined) {
            const result: unknown = invocation.turn.validate();
            if (result !== undefined) {
              // A closed oracle consumes already-observed client facts. It
              // cannot hold the reservation open on additional async work.
              if (result instanceof Promise) void result.catch(() => undefined);
              throw new Error('client turn oracle must be synchronous');
            }
            if (failed || active !== invocation) throw new Error('client turn validation was cancelled');
            invocation.outcome = invocation.turn.number === 3 ? 'passed' : 'continue';
          } else {
            if (pending === undefined) throw new Error('client request lacks continuation or terminal');
            invocation.outcome = 'continue';
          }
          return invocation.outcome;
        },
      });
      // executeRequest resolves only after the controller has settled/released.
      if (failed || invocation.outcome === undefined) throw new Error('client request did not settle after delivery');
      if (invocation.turn !== undefined) completedTurns = invocation.turn.number;
      complete = invocation.outcome === 'passed';
      active = undefined;
      entry.done.resolve();
      invocation.turn?.done.resolve();
      if (complete) {
        input.signal.removeEventListener('abort', fail);
        if (pending !== undefined) throw new Error('completed client case has a pending request');
      } else if (pending !== undefined) {
        const next = pending;
        pending = undefined;
        void pump(next);
      }
    } catch {
      fail();
      entry.done.reject(new Error('client request lifetime failed'));
      invocation.turn?.done.reject(new Error('client request lifetime failed'));
      if (active === invocation) active = undefined;
    }
  };

  return Object.freeze({
    submit(request: RequestValue): Promise<void> {
      if (failed || complete) return Promise.reject(new Error('client request lifetime is closed'));
      if (active !== undefined && (!active.delivered || pending !== undefined || active.turn !== undefined)) {
        fail();
        return Promise.reject(new Error('client request overlap rejected'));
      }
      const entry: Entry = { request, done: deferred<void>() };
      if (active === undefined) void pump(entry);
      else {
        pending = entry;
        active.wake.resolve();
      }
      return entry.done.promise;
    },
    finishTurn(number: number, validate: () => void): Promise<void> {
      if (failed || complete || active === undefined || active.turn !== undefined || pending !== undefined || number !== completedTurns + 1 || number > 3) {
        fail();
        return Promise.reject(new Error('client turn terminal is not bound to the active request'));
      }
      const turn: Turn = { number, validate, done: deferred<void>() };
      active.turn = turn;
      active.wake.resolve();
      return turn.done.promise;
    },
    stop: fail,
    get completed(): boolean { return complete; },
  });
}
