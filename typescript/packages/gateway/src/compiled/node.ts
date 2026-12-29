import { serve } from '@hono/node-server';
import { createCompiledGatewayApp, type CompiledGatewayApp } from './app.js';
import type { CompiledGatewayDeps } from './app/gateway-inputs.js';
import { createProviderTransport } from '../runtime/provider-transport.js';
import { resourceCleanup } from '../runtime/resource-cleanup.js';

export { createCompiledConfigGateway } from './config-server.js';
export type { CompiledConfigGateway, CompiledConfigServerOptions } from './config-server.js';

export interface StartedCompiledGateway {
  readonly port: number;
  readonly host: string;
  readonly gateway: CompiledGatewayApp;
  close(): Promise<void>;
}

/**
 * Explicit Node runtime entrypoint for compiled mode, with an already-composed
 * auth environment and no legacy gateway configuration.
 */
export async function startCompiledNodeGateway(
  deps: CompiledGatewayDeps,
  options: { readonly port: number; readonly hostname?: string },
): Promise<StartedCompiledGateway> {
  const transport = createProviderTransport();
  let gateway: CompiledGatewayApp | undefined;
  const cleanup = resourceCleanup([() => gateway?.runtime.close(), () => transport.close()], 'compiled gateway');
  try {
    gateway = createCompiledGatewayApp(transport.compose(deps));
  } catch (error) {
    return cleanup.failedStartup(error);
  }
  const serving = gateway;
  return new Promise((resolve, reject) => {
    const failListen = (error: unknown): void => {
      void cleanup.failedStartup(error).catch(reject);
    };
    let server: ReturnType<typeof serve>;
    try {
      server = serve({ fetch: serving.app.fetch, port: options.port, ...(options.hostname === undefined ? {} : { hostname: options.hostname }) }, (info) => {
        server.off('error', failListen);
        let closing: Promise<void> | undefined;
        resolve({
          port: info.port,
          host: info.address,
          gateway: serving,
          close: () => {
            closing ??= cleanup.close(() => new Promise<void>((done, fail) =>
              server.close((error) => error == null ? done() : fail(error))));
            return closing;
          },
        });
      });
    } catch (error) {
      failListen(error);
      return;
    }
    server.once('error', failListen);
  });
}
