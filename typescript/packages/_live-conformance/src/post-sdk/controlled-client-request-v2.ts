import type { ControlledProviderExecutionV2 } from './controlled-provider-fetch-v2.js';
import { createControlledProviderExecutionPortsV2 } from './controlled-provider-fetch-v2.js';
import { createClientRequestLifecycleV2 } from './client-request-lifecycle-v2.js';
import type { RunControllerV2 } from './run-controller-v2.js';

/** Connect the existing one-fetch ports to a long-lived client/HTTP lifetime. */
export function createControlledClientRequestPortsV2<RequestValue>(input:
  Omit<ControlledProviderExecutionV2, 'execution'> & {
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
    readonly validatePublicRequest: (request: RequestValue) => void;
    /** Call afterDelivery only after the actual public pipeline drains. */
    readonly deliverPublicRequest: (request: RequestValue, context: {
      readonly fetchImpl: typeof fetch;
      readonly signal: AbortSignal;
      readonly afterDelivery: () => Promise<'continue' | 'passed'>;
    }) => Promise<'continue' | 'passed'>;
  }) {
  let controller: RunControllerV2 | undefined;
  let callNumber = 0;
  const pendingSubmissions = new Set<Promise<void>>();
  let stopping: Promise<void> | undefined;
  let invocation: Readonly<{
    request: RequestValue;
    afterDelivery: () => Promise<'continue' | 'passed'>;
  }> | undefined;
  const ports = createControlledProviderExecutionPortsV2({ ...input,
    execution: { mode: 'compiled-engine', executeCompiled: async ({ fetchImpl, signal }) => {
      const current = invocation;
      if (current === undefined) throw new Error('client executor has no active public request');
      const cancel = () => lifecycle.stop();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        if (signal.aborted) throw new Error('client public delivery was cancelled');
        let lifecycleOutcome: 'continue' | 'passed' | undefined;
        const outcome = await input.deliverPublicRequest(current.request, { fetchImpl, signal,
          afterDelivery: async () => {
            const approved = await current.afterDelivery();
            lifecycleOutcome = approved;
            return approved;
          },
        });
        if (invocation !== current || signal.aborted) throw new Error('client public delivery was cancelled');
        if (lifecycleOutcome === undefined || outcome !== lifecycleOutcome)
          throw new Error('client delivery outcome differs from the validated lifecycle');
        return lifecycleOutcome;
      } finally { signal.removeEventListener('abort', cancel); }
    } },
  });
  const lifecycle = createClientRequestLifecycleV2<RequestValue>({ signal: input.signal,
    executeRequest: async (request, { signal, afterDelivery }) => {
      if (controller === undefined || invocation !== undefined) throw new Error('client request has no exclusive controller binding');
      const current = Object.freeze({ request, afterDelivery });
      invocation = current;
      try {
        await controller.run({
          caseId: input.caseBinding.authority.scenario.caseId,
          callNumber: ++callNumber,
          validateRequest: () => input.validatePublicRequest(request),
          signal, timeoutMs: input.timeoutMs,
        });
      } finally {
        if (invocation === current) invocation = undefined;
      }
    },
  });
  return Object.freeze({ ...ports,
    attachController(value: RunControllerV2): void {
      if (controller !== undefined) throw new Error('client controller is already attached');
      controller = value;
    },
    submit(request: RequestValue): Promise<void> {
      const submitted = lifecycle.submit(request);
      pendingSubmissions.add(submitted);
      void submitted.then(() => pendingSubmissions.delete(submitted), () => pendingSubmissions.delete(submitted));
      return submitted;
    },
    finishTurn: lifecycle.finishTurn,
    stop(): Promise<void> {
      lifecycle.stop();
      stopping ??= Promise.allSettled([...pendingSubmissions]).then(() => { controller?.stop(); });
      return stopping;
    },
    get completed(): boolean { return lifecycle.completed; },
  });
}
