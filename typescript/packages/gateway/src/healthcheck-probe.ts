import { request } from 'node:http';

export const DEFAULT_HEALTHCHECK_URL = 'http://127.0.0.1:4000/readyz';
export const HEALTHCHECK_TIMEOUT_MS = 2_000;

export type HealthcheckResult =
  | { readonly healthy: true }
  | { readonly healthy: false; readonly retryable: boolean; readonly reason: string };

/** Whether the gateway answers 200 on its readiness path within the timeout. */
export function checkGatewayReadiness(url = DEFAULT_HEALTHCHECK_URL, timeoutMs = HEALTHCHECK_TIMEOUT_MS, headers: Readonly<Record<string, string>> = {}): Promise<HealthcheckResult> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (result: HealthcheckResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      outgoing.destroy();
      resolve(result);
    };
    const outgoing = request(url, { method: 'GET', agent: false, headers }, (response) => {
      response.resume();
      response.on('error', (error) => settle({ healthy: false, retryable: true, reason: `${url} broke off its answer: ${error.message}` }));
      response.on('end', () => {
        settle(response.statusCode === 200
          ? { healthy: true }
          : { healthy: false, retryable: false, reason: `${url} answered ${response.statusCode}` });
      });
    });
    const timer = setTimeout(() => settle({ healthy: false, retryable: true, reason: `${url} gave no answer within ${timeoutMs} ms` }), timeoutMs);
    outgoing.on('error', (error: NodeJS.ErrnoException) => settle({ healthy: false, retryable: true, reason: `${url} is unreachable: ${error.code ?? error.message}` }));
    outgoing.end();
  });
}
