import { TenantConfigurationSchema, type CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { createCompiledGatewayApp } from './app.js';
import type { CompiledGatewayDeps } from './app/gateway-inputs.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { type InstalledCompiledGatewayAuthority } from './installed-authority.js';
import type { GatewayConfig } from '../config/types.js';
import type { EnvSource } from '@tokedex/engine';
import { defaultTestAuthority } from './installed-authority.fixtures.js';
import { servesOwnId } from './served-groups.fixtures.js';

/** Placeholder credentials for every environment-backed tenant in an offline authority. */
export function testProviderEnv(installed: InstalledCompiledGatewayAuthority = defaultTestAuthority()): Record<string, string> {
  return Object.fromEntries(TenantConfigurationSchema.parse(installed.authoring.tenantConfiguration).providerTenants
    .filter((tenant) => tenant.credentialResolverRef.kind === 'environment')
    .map((tenant) => [tenant.credentialResolverRef.reference, 'fixture-provider-key']));
}

export interface TestGatewayOptions extends Pick<CompiledGatewayDeps, 'logger' | 'observability' | 'observabilityEnabled' | 'traceByDefault' | 'sinks' | 'audit' | 'now' | 'userManagement'> {
  readonly config: GatewayConfig;
  readonly env: EnvSource;
  readonly fetchImpl?: typeof fetch;
  /** The installed authority to serve; the shipped one by default. */
  readonly installed?: InstalledCompiledGatewayAuthority;
}

export function createTestCompiledApp(options: TestGatewayOptions) {
  const { config, env, fetchImpl, installed, ...gatewayOptions } = options;
  const { authority } = installed ?? defaultTestAuthority();
  return createCompiledGatewayApp({
    ...createCompiledGatewayDepsFromStore({ state: { config }, baseEnv: env, authority, installed: authority,
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    }),
    ...gatewayOptions,
  }).app;
}

/**
 * A model addressed by its own id on each of `clientDialects` and served upstream there only on the OpenAI Chat
 * wire, so a test whose upstream answers Chat Completions can call it on all of them. By trait.
 */
export function openAiChatModel(installed: InstalledCompiledGatewayAuthority = defaultTestAuthority(),
  clientDialects: readonly string[] = ['openai.chat-completions']): string {
  const compiled = installed.authority.input as CompiledProviderConfiguration;
  const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const chatWire = (group: CompiledProviderConfiguration['deploymentGroups'][number]) => servesOwnId(group)
    && group.deploymentIds.every((id) => deployments.get(id)?.operations.every((operation) => operation.providerDialectId === 'openai.chat-completions') === true);
  const [model] = [...new Set(compiled.deploymentGroups.map((group) => group.publicModelId))].filter((candidate) => clientDialects.every((clientDialectId) =>
    compiled.deploymentGroups.some((group) => group.publicModelId === candidate && servesOwnId(group, clientDialectId) && chatWire(group)))).sort();
  if (model === undefined) throw new Error(`the catalogue has no model served on the OpenAI Chat wire under its own id on ${clientDialects.join(' and ')}`);
  return model;
}
