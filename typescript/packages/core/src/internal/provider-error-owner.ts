import { extractRouterErrorData, materializeRouterError } from '../errors.js';
import type { ProviderClient } from '../provider.js';

/** Keep protocol-owned failures typed while attributing them to the selected provider. */
export function withProviderErrorOwner<T extends ProviderClient>(client: T, provider: string): T {
  const ownedError = (error: unknown): unknown => {
    const data = extractRouterErrorData(error);
    return data?.kind === 'Provider' || data?.kind === 'Network'
      ? materializeRouterError({ ...data, provider }) : error;
  };
  const call = <Args extends unknown[], Result>(method: (...args: Args) => Promise<Result>) => async (...args: Args): Promise<Result> => {
    try { return await method.call(client, ...args); }
    catch (error) { throw ownedError(error); }
  };
  const stream = <Args extends unknown[], Event>(method: (...args: Args) => AsyncIterable<Event>) => async function* (...args: Args): AsyncGenerator<Event> {
    try { yield* method.call(client, ...args); }
    catch (error) { throw ownedError(error); }
  };
  return {
    ...client,
    chat: call(client.chat),
    ...(client.stream === undefined ? {} : { stream: stream(client.stream) }),
    ...(client.invoke === undefined ? {} : { invoke: call(client.invoke) }),
    ...(client.streamEvents === undefined ? {} : { streamEvents: stream(client.streamEvents) }),
    ...(client.countInputTokens === undefined ? {} : { countInputTokens: call(client.countInputTokens) }),
  };
}
