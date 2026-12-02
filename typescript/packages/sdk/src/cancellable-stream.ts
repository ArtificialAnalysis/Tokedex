/** Abort a pending read before queuing the generator's return behind it. */
export function cancellableStream<T, R>(
  signal: AbortSignal | undefined,
  create: (signal: AbortSignal) => AsyncGenerator<T, R, void>,
): AsyncGenerator<T, R, void> {
  const abort = new AbortController();
  const iterator = create(signal === undefined ? abort.signal : AbortSignal.any([signal, abort.signal]));
  const finish = iterator.return.bind(iterator);
  iterator.return = (value) => {
    abort.abort();
    return finish(value);
  };
  return iterator;
}
