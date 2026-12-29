import { globalAgent } from 'node:http';
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';
import { openAiCompatibleHost } from '@tokedex/openai-compatible';
import { CompiledProviderConfigurationSchema } from '@tokedex/provider-configuration';
import { resolveCompiledEndpoint } from '@tokedex/engine';
import type { CompiledGatewayDeps } from '../compiled/app/gateway-inputs.js';

/** Shared by all compiled candidates in one Node gateway lifetime. */
export function createProviderTransport() {
  const pools = new Map<number, Agent | EnvHttpProxyAgent>();
  let closing: Promise<void> | undefined;
  return {
    compose(deps: CompiledGatewayDeps): CompiledGatewayDeps {
      if (deps.compiled.ports.fetchImpl !== undefined) return deps;
      if (closing !== undefined) throw new Error('provider transport is closed');
      const targets = new Map<string, number>();
      for (const deployment of CompiledProviderConfigurationSchema.parse(deps.compiled.input).deployments) {
        const host = openAiCompatibleHost(deployment.providerId);
        if (host?.connectAttemptTimeoutMs === undefined) continue;
        let origin: string;
        try { origin = resolveCompiledEndpoint({ tenantId: deps.tenantId, deployment }, deps.compiled.ports.slotResolver).origin; }
        catch { continue; }
        targets.set(`${origin}${host.pathPrefix}/chat/completions`, host.connectAttemptTimeoutMs);
        if (!pools.has(host.connectAttemptTimeoutMs)) {
          // Older Node versions lack proxyEnv and retain direct connections.
          const Pool = (globalAgent as typeof globalAgent & { options: { proxyEnv?: unknown } }).options.proxyEnv !== undefined
            ? EnvHttpProxyAgent : Agent;
          pools.set(host.connectAttemptTimeoutMs, new Pool({
            connect: { autoSelectFamilyAttemptTimeout: host.connectAttemptTimeoutMs },
          }));
        }
      }
      if (targets.size === 0) return deps;
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        const timeout = targets.get(url);
        if (timeout === undefined) return globalThis.fetch(input, init);
        if (input instanceof Request) throw new TypeError('provider transport accepts a URL, not a Request');
        if (closing !== undefined) throw new Error('provider transport is closed');
        const dispatcher = pools.get(timeout)!;
        // Match the npm dispatcher with its own fetch, keeping the public Web seam.
        const response = await undiciFetch(url, {
          ...(init as Parameters<typeof undiciFetch>[1]), dispatcher,
        });
        return response as unknown as Response;
      };
      return { ...deps, compiled: { ...deps.compiled, ports: { ...deps.compiled.ports, fetchImpl } } };
    },
    close(): Promise<void> {
      closing ??= Promise.all([...pools.values()].map((pool) => pool.close())).then(() => undefined);
      return closing;
    },
  };
}
