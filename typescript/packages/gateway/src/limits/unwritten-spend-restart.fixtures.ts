// The gateway the unwritten-spend restart suites serve from, on embedded
// SQLite (unwritten-spend-restart.test.ts) and on Postgres
// (unwritten-spend-restart.postgres.test.ts).
//
// Every gateway is composed as the `tokedex-gateway` bin composes it:
// createBackendsFromEnv opens the stores, accessStoresOf hands them over,
// startStandaloneServer serves on a random port with `onShutdown` closing the
// backends, and `close()` is what SIGTERM runs before the bin exits. Every
// call is a real HTTP request priced at $20 by an operator override; the
// upstream is answered in process.

import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { MASTER, mintInferenceKey } from '../access/access.fixtures.js';
import { workspaceEntity } from '../access/control-plane.fixtures.js';
import { NANO_USD_PER_USD } from '../access/contract/index.js';
import type { AccessRuntime } from '../access/runtime.js';
import { accessStoresOf, createBackendsFromEnv } from '../runtime/backends.js';
import { startStandaloneServer } from '../runtime/standalone.js';
import { OWNER, limitsModel, upstreamAnswer } from './limits.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

export const usd = (value: number) => Math.round(value * NANO_USD_PER_USD);
// 5 input tokens at $2 and 2 output tokens at $5 (per token): $20 a call.
const PRICE = { input: '2000000', output: '5000000' };
const MASTER_KEY = 'unwritten-spend-master';
const CUSTODY = testCredentialCustody();
const installed = defaultTestAuthority();
const MODEL = limitsModel(installed);

export interface Gateway {
  readonly runtime: AccessRuntime;
  readonly warnings: string[];
  request(token: string): Promise<number>;
  /** The bin's graceful shutdown: the server, user management, then `onShutdown` closes the backends. */
  close(): Promise<void>;
}

/** One gateway process, booted the way the bin boots one. */
export async function gateway(env: Record<string, string>, options: { readonly storePath?: string; readonly first?: boolean } = {}): Promise<Gateway> {
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  const backends = await createBackendsFromEnv(env, { installed: defaultTestAuthority(), ...(options.storePath === undefined ? {} : { storePath: options.storePath }), warn });
  try {
    if (options.first === true) {
      await backends.configStore.write(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER_KEY, env) } } }, installed));
    }
    const stores = await accessStoresOf(backends);
    if (options.first === true) await stores.store.commit(randomUUID(), [{ op: 'put_entity', entity: workspaceEntity(OWNER, 'Project'), expectedRevision: null }]);
    const server = await startStandaloneServer({
      store: backends.configStore,
      baseEnv: env,
      custody: CUSTODY,
      compiled: { ...installed, fetchImpl: async (input) => upstreamAnswer(String(input instanceof Request ? input.url : input)) },
      userManagement: stores,
      backends,
      onShutdown: () => backends.close(),
      dataPlane: { warn, logger: () => undefined },
    });
    return {
      runtime: server.userManagement,
      warnings,
      request: async (token) => {
        const response = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: MODEL.model, messages: [{ role: 'user', content: 'hi' }] }),
        });
        await response.arrayBuffer();
        return response.status;
      },
      close: () => server.close(),
    };
  } catch (error) {
    await backends.close();
    throw error;
  }
}

/** A workspace key, the $20 price, and, when `limitUsd` is given, a lifetime budget on the key. */
export async function provision(runtime: AccessRuntime, limitUsd?: number): Promise<{ keyId: string; token: string }> {
  const { keyId, token } = await mintInferenceKey(runtime.service, { type: 'inference', name: limitUsd === undefined ? 'unbudgeted' : 'budgeted', owner: { kind: 'service', userId: null, workspaceId: OWNER }, expiresAt: null, allowedModels: null });
  await runtime.service.mutate(MASTER, {
    action: 'price_override.set', resource: { type: 'price_override', id: `${MODEL.provider}:${MODEL.upstream}` },
    plan: (tx) => tx.pricing.setPriceOverride({ provider: MODEL.provider, model: MODEL.upstream, price: PRICE }),
  });
  if (limitUsd !== undefined) {
    await runtime.service.mutate(MASTER, {
      action: 'budget.create', resource: { type: 'budget', id: 'bud_pending' },
      plan: (tx) => tx.budgets.put({ target: { kind: 'key', id: keyId }, window: 'total', limitNanoUsd: usd(limitUsd), unknownPrice: 'block', alertThresholds: [], note: null }),
    });
  }
  return { keyId, token };
}

/** Every message an error carries, through the AggregateErrors shutdown nests. */
export const messages = (error: unknown): string[] =>
  error instanceof AggregateError ? [error.message, ...error.errors.flatMap(messages)] : [error instanceof Error ? error.message : String(error)];

export const kept = (dir: string): string[] => {
  try {
    return readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
  } catch {
    return [];
  }
};
