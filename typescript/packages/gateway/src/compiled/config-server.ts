// Node runtime for a declarative compiled config file: the compiled data plane
// alone, with no control plane, dashboard or observability read API, and no
// store. Like legacy declarative mode it keeps continuations and health in
// memory and records observability only through the environment's drains.

import { serve } from '@hono/node-server';
import { GatewayError, createHealthTracker, type EnvSource } from '@tokedex/engine';
import {
  VERIFIER_ROOT_DIR_ENV,
  VERIFIER_ROOT_ENV,
  VERIFIER_ROOT_FILE,
  normalizeVerifierRoot,
  readVerifierRootIn,
  verifierRoot,
} from '../auth/verifier-root.js';
import { resolveMaxRequestBytes } from '../config/request-body-limit.js';
import { createGatewayObservabilityFromEnv } from '../observability/env.js';
import { observabilityEnvWarning, resolveObservabilityEnabled } from '../observability/store/index.js';
import { disabledAdminEntries, resolveAdminState, type AdminInstalledAuthority } from './admin-lifecycle.js';
import { createCompiledGatewayApp, type CompiledGatewayApp } from './app.js';
import { compiledConfigState, narrowCompiledConfigFile, type CompiledConfigFile } from './config-file.js';
import type { GatewayLogger } from '../logging/logger.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { assertInstalledAuthority, createInstalledCompiledGatewayAuthority, type InstalledCompiledGatewayAuthority } from './installed-authority.js';
import { createProviderTransport } from '../runtime/provider-transport.js';
import { credentialWarnings } from '../control-plane/credential-bindings.js';
import { workloadIdentityMinterFromEnv } from '../control-plane/identity-sources.js';
import { createCompiledDocumentServices } from './document-services.js';
import { resourceCleanup } from '../runtime/resource-cleanup.js';

export interface CompiledConfigServerOptions {
  /** Provider credentials and the verifier root resolve from this environment. */
  readonly baseEnv: EnvSource;
  /** The installed reviewed authority to serve. */
  readonly installed?: AdminInstalledAuthority & Pick<InstalledCompiledGatewayAuthority, 'authority'>;
  /** Caller-owned transport seam; the CLI uses the Node gateway default. */
  readonly fetchImpl?: typeof fetch;
  /** The request log; defaults to the gateway's structured stdout log. */
  readonly logger?: GatewayLogger;
  readonly warn?: (message: string) => void;
}

export interface CompiledConfigGateway {
  readonly gateway: CompiledGatewayApp;
  close(): Promise<void>;
}

export interface StartedCompiledConfigServer extends CompiledConfigGateway {
  readonly port: number;
  /** The address actually bound. */
  readonly host: string;
}

async function composeCompiledConfigGateway(
  file: CompiledConfigFile,
  options: CompiledConfigServerOptions,
) {
  const installed = options.installed === undefined ? createInstalledCompiledGatewayAuthority() : assertInstalledAuthority(options.installed);
  const baseEnv = withSuppliedVerifierRoot(options.baseEnv);
  const maxRequestBytes = resolveMaxRequestBytes(baseEnv, file.server.maxRequestBytes);
  const state = compiledConfigState(file, installed);
  const authority = resolveAdminState(state, installed);
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const enablement = resolveObservabilityEnabled(baseEnv, file.server.observability?.enabled);
  const envWarning = observabilityEnvWarning(baseEnv);
  if (envWarning !== undefined) warn(envWarning);
  for (const problem of disabledAdminEntries(state, installed)) {
    warn(JSON.stringify({ event: 'operator_entry_disabled', ...problem }));
  }
  const observability = createGatewayObservabilityFromEnv(baseEnv);
  const health = createHealthTracker();
  const transport = createProviderTransport();
  const documents = createCompiledDocumentServices();
  const workloadIdentity = workloadIdentityMinterFromEnv(baseEnv, options.fetchImpl ?? fetch, warn);
  // With no Providers page here, the log is where an ignored key or an unusable principal is said.
  for (const line of credentialWarnings(state, baseEnv, file.providerKeyPools === undefined ? {} : { pooledReferences: new Set(file.providerKeyPools.slots.map(({ slot }) => slot)) })) warn(`[tokedex] ${line}`);
  let gateway: CompiledGatewayApp | undefined;
  const cleanup = resourceCleanup([
    () => observability?.forceFlush?.(),
    () => observability?.shutdown?.(),
    () => gateway?.runtime.close(),
    () => health.close(),
    () => transport.close(),
    () => documents.close(),
  ], 'compiled config gateway');
  try {
    gateway = createCompiledGatewayApp(transport.compose(createCompiledGatewayDepsFromStore({
      state,
      baseEnv,
      authority,
      ...(file.providerKeyPools === undefined ? {} : { providerKeyPools: file.providerKeyPools }),
      health,
      maxRequestBytes,
      ...(observability === undefined ? {} : { observability }),
      observabilityEnabled: enablement.enabled,
      traceByDefault: enablement.enabled,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(workloadIdentity === undefined ? {} : { workloadIdentity }),
      documentFetch: documents.documentFetch,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    })));
  } catch (error) {
    return cleanup.failedStartup(error);
  }
  return { gateway, cleanup };
}

/** Build a Node gateway from trusted declarative configuration without opening a listener. */
export async function createCompiledConfigGateway(
  config: unknown,
  options: CompiledConfigServerOptions,
): Promise<CompiledConfigGateway> {
  const file = narrowCompiledConfigFile(config, 'embedded gateway');
  const { gateway, cleanup } = await composeCompiledConfigGateway(file, options);
  let closing: Promise<void> | undefined;
  return { gateway, close: () => closing ??= cleanup.close() };
}

/** Listens on every interface, which a container needs, unless `hostname` names one address. */
export async function startCompiledConfigServer(
  file: CompiledConfigFile,
  options: CompiledConfigServerOptions & { readonly hostname?: string },
): Promise<StartedCompiledConfigServer> {
  const { gateway: serving, cleanup } = await composeCompiledConfigGateway(file, options);

  return new Promise((resolveServer, reject) => {
    const failListen = (error: unknown): void => {
      void cleanup.failedStartup(error).catch(reject);
    };
    let server: ReturnType<typeof serve>;
    try {
      server = serve({ fetch: serving.app.fetch, port: file.server.port, ...(options.hostname === undefined ? {} : { hostname: options.hostname }) }, (info) => {
        server.off('error', failListen);
        let shutdownPromise: Promise<void> | undefined;
        const shutdown = (): Promise<void> => {
          if (shutdownPromise === undefined) {
            process.off('SIGTERM', onSignal);
            process.off('SIGINT', onSignal);
            shutdownPromise = cleanup.close(() => new Promise<void>((done, fail) =>
              server.close((error) => (error == null ? done() : fail(error)))));
          }
          return shutdownPromise;
        };
        // Flush buffered spans before a container stop or Ctrl-C exits.
        const onSignal = (): void => {
          void shutdown().finally(() => process.exit(0));
        };
        process.once('SIGTERM', onSignal);
        process.once('SIGINT', onSignal);
        resolveServer({ port: info.port, host: info.address, gateway: serving, close: shutdown });
      });
    } catch (error) {
      failListen(error);
      return;
    }
    server.once('error', failListen);
  });
}

/**
 * The file's verifiers were computed under one root; a root minted here could
 * never check them, and each replica would mint its own. So the root must be
 * supplied: it is read once, never created, and pinned into the env the server
 * resolves, so no later lookup can fall back to minting one.
 */
function withSuppliedVerifierRoot(env: EnvSource): EnvSource {
  let root: string | undefined = normalizeVerifierRoot(env[VERIFIER_ROOT_ENV] ?? '', VERIFIER_ROOT_ENV);
  const dir = env[VERIFIER_ROOT_DIR_ENV];
  if (root === '' && dir !== undefined && dir !== '') root = readVerifierRootIn(dir);
  if (root === undefined || root === '') {
    throw new GatewayError(
      'Configuration',
      `a compiled config file requires ${VERIFIER_ROOT_ENV}, or ${VERIFIER_ROOT_DIR_ENV} holding an existing ${VERIFIER_ROOT_FILE}: ` +
        'the root its masterKeyVerifier and virtual-key verifiers were computed under. Declarative mode never creates one.',
    );
  }
  return { ...env, [VERIFIER_ROOT_ENV]: verifierRoot({ [VERIFIER_ROOT_ENV]: root }) };
}
