import { AsyncLocalStorage } from 'node:async_hooks';
import type { ControlledProviderExecutionV2 } from './controlled-provider-fetch-v2.js';
import { createControlledClientRequestPortsV2 } from './controlled-client-request-v2.js';

export interface ClientHttpDeliveryV2 {
  readonly request: Request;
  readonly deliver: (response: Response, signal: AbortSignal) => Promise<void>;
}

type Scope = { readonly fetchImpl: typeof fetch; readonly signal: AbortSignal; closed: boolean };

/** Bridges one controller-owned native fetch through an injected public HTTP handler. */
export function createControlledClientHttpPortsV2(input:
  Omit<ControlledProviderExecutionV2, 'execution'> & {
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
    readonly validatePublicRequest: (request: ClientHttpDeliveryV2) => void;
    readonly createGatewayHandler: (fetchImpl: typeof fetch) => (request: Request) => Promise<Response> | Response;
  }) {
  const scopes = new AsyncLocalStorage<Scope>();
  const gatewayFetch: typeof fetch = async (request, init) => {
    const scope = scopes.getStore();
    if (scope === undefined || scope.closed || scope.signal.aborted)
      throw new Error('client HTTP fetch is outside its active invocation');
    return scope.fetchImpl(request, init);
  };
  const handler = input.createGatewayHandler(gatewayFetch);
  const ports = createControlledClientRequestPortsV2<ClientHttpDeliveryV2>({
    ...input,
    deliverPublicRequest: async (delivery, context) => {
      const scope: Scope = { fetchImpl: context.fetchImpl, signal: AbortSignal.any([context.signal, delivery.request.signal]), closed: false };
      const cancel = () => { void ports.stop(); };
      delivery.request.signal.addEventListener('abort', cancel, { once: true });
      try {
        return await scopes.run(scope, async () => {
          if (scope.signal.aborted) throw new Error('client HTTP delivery was cancelled');
          const response = await handler(new Request(delivery.request, { signal: scope.signal }));
          await delivery.deliver(response, scope.signal);
          if (!response.ok) throw new Error('client HTTP handler returned non-2xx after delivery');
          return context.afterDelivery();
        });
      } finally {
        scope.closed = true;
        delivery.request.signal.removeEventListener('abort', cancel);
      }
    },
  });
  return ports;
}
