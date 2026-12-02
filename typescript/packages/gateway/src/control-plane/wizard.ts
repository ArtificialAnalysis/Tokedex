// The init wizard. Split in two so the logic is unit-testable without I/O:
//   - `buildStateFromAnswers` — PURE: answers → `StoreState`. No prompts, no
//     fs, no randomness. This is the testable core.
//   - `runWizard` — the interactive shell, with prompt I/O INJECTED as a
//     `PromptIo`. The Node bin (`cli.ts`) supplies a readline-backed impl;
//     tests supply a scripted one.

import { computeMasterKeyVerifier } from '../auth/master-key.js';
import type { EnvSource } from '@tokedex/engine';
import { confirmMasterKeyRetained, resolveBootstrapMasterKey, type Env as MasterKeyEnv } from './master-key-provisioning.js';
import { validateConfig } from '../config/validate-config.js';
import { GatewayError } from '@tokedex/engine';
import { PROVIDER_DESCRIPTORS, type ProviderDescriptor } from '@tokedex/engine';
import type { GatewayConfig } from '../config/types.js';
import type { StoreState } from '../config/store-state.js';
import { narrowTenantConfiguration } from '../compiled/group-authoring.js';
import { listCredentialBindings } from './credential-bindings.js';
import { companionReferences } from '@tokedex/core/provider-utils';

/**
 * A value the installed compiled catalogue binds for a provider: its key, a
 * companion the key's signing profile requires (an AWS access key id), a
 * Bedrock API key a signing profile accepts instead of its key pair, or a
 * tenant slot (an AWS region, an Azure resource name). Each is sealed like a
 * key and read sealed-before-environment, so a host is configurable here.
 */
export interface CompiledCredential {
  readonly name: string;
  readonly providers: ReadonlyArray<string>;
  readonly kind: 'key' | 'companion' | 'bearer-token' | 'slot';
}

const KIND_LABEL: Readonly<Record<CompiledCredential['kind'], string>> = {
  key: 'API key',
  companion: 'key id',
  // AWS hands out a Bedrock API key as AWS_BEARER_TOKEN_BEDROCK; the gateway reads it under its own name.
  'bearer-token': 'Bedrock API key, used when the key pair is blank (paste the value AWS gives as AWS_BEARER_TOKEN_BEDROCK),',
  slot: 'setting',
};

export interface CompiledWizardAnswers {
  /** Pasted values by credential name; a blank answer leaves that name to the environment. */
  readonly credentials: Readonly<Record<string, string>>;
  readonly port: number;
  readonly masterKey: string;
}

interface AuthoringProviderApis {
  readonly providerApis?: ReadonlyArray<{ readonly providerId: string; readonly authProfiles?: Readonly<Record<string, { readonly type: string }>> }>;
}

/**
 * The environment values a compiled tenant binds, in name order: each tenant's
 * key, the companions its provider's signing profiles require, a Bedrock API
 * key a signing profile accepts instead, and its slots.
 */
export function compiledCredentials(authoring: { readonly tenantConfiguration: unknown; readonly catalogue: unknown }): ReadonlyArray<CompiledCredential> {
  const credentials = new Map<string, { kind: CompiledCredential['kind']; providers: Set<string> }>();
  const add = (name: string, kind: CompiledCredential['kind'], providerId: string) => {
    const entry = credentials.get(name) ?? { kind, providers: new Set<string>() };
    entry.providers.add(providerId);
    credentials.set(name, entry);
  };
  const providerApis = (authoring.catalogue as AuthoringProviderApis | undefined)?.providerApis ?? [];
  for (const tenant of narrowTenantConfiguration(authoring.tenantConfiguration).providerTenants) {
    if (tenant.credentialResolverRef.kind !== 'environment') continue;
    add(tenant.credentialResolverRef.reference, 'key', tenant.providerId);
    for (const api of providerApis.filter((entry) => entry.providerId === tenant.providerId)) {
      for (const profile of Object.values(api.authProfiles ?? {})) {
        for (const name of companionReferences(profile).required) add(name, 'companion', tenant.providerId);
        const bearerToken = profile.type === 'aws-sigv4' ? (profile as { readonly bearerTokenReference?: string }).bearerTokenReference : undefined;
        if (bearerToken !== undefined) add(bearerToken, 'bearer-token', tenant.providerId);
      }
    }
    for (const slot of Object.values((tenant as { readonly slotResolverRefs?: Readonly<Record<string, { readonly kind: string; readonly reference: string }>> }).slotResolverRefs ?? {})) {
      if (slot.kind === 'environment') add(slot.reference, 'slot', tenant.providerId);
    }
  }
  return [...credentials.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, { kind, providers }]) => ({ name, kind, providers: [...providers].sort() }));
}

/** Gateway settings only: the caller seals `answers.credentials` before the first write. */
export function buildCompiledStateFromAnswers(answers: Pick<CompiledWizardAnswers, 'port' | 'masterKey'>, env: EnvSource): StoreState {
  const config: GatewayConfig = {
    server: { port: answers.port, masterKeyVerifier: computeMasterKeyVerifier(answers.masterKey, env) },
  };
  return { config: validateConfig(config) };
}

/**
 * The compiled counterpart of `formatServedModels`. Which models answer depends
 * on the reviewed catalogue and on each provider key, so this reports where
 * every bound key comes from rather than naming models.
 */
export function formatCompiledServing(state: StoreState, env: EnvSource): string {
  const keys = listCredentialBindings(state, env).map(({ name, source }) =>
    `${name} ${source === 'store' ? 'stored' : source === 'environment' ? 'from the environment' : 'not set'}`,
  );
  return [
    'Serving the reviewed model catalogue: a model is listed at /v1/models once its provider key is set.',
    `Provider keys: ${keys.join(', ')}`,
  ].join('\n');
}

export interface PromptIo {
  ask(question: string): Promise<string>;
  /**
   * Ask WITHOUT echoing what is typed — the master-key re-entry, and nothing
   * else.
   *
   * The re-entry is the one prompt in this CLI whose ANSWER is the secret. The
   * notice above it prints the key once, deliberately; having the operator then
   * type it back into the same scrollback puts a second copy there, in a
   * terminal that is very often a `docker run` log, a CI step, or a session
   * someone screen-shares. One copy is a product decision. Two is an accident.
   *
   * REQUIRED, not optional-with-a-fallback: an implementation that quietly
   * inherited `ask` would echo the master key, which is the exact defect this
   * exists to close. Making the compiler name every `PromptIo` is the point — a
   * scripted one answers it with the same script, and the terminal one mutes.
   */
  askHidden(question: string): Promise<string>;
}

export interface WizardOptions {
  generateMasterKey(): string;
  readonly defaultPort: number;
}

export interface CompiledWizardOptions extends WizardOptions {
  readonly credentials: ReadonlyArray<CompiledCredential>;
}

export async function runCompiledWizard(io: PromptIo, opts: CompiledWizardOptions): Promise<CompiledWizardAnswers> {
  const credentials: Record<string, string> = {};
  for (const credential of opts.credentials) {
    const providers = credential.providers
      .map((id) => (PROVIDER_DESCRIPTORS as Readonly<Record<string, ProviderDescriptor | undefined>>)[id]?.displayName ?? id)
      .join(' / ');
    const value = (await io.ask(`${providers} ${KIND_LABEL[credential.kind]} for ${credential.name} (blank uses the environment): `)).trim();
    if (value !== '') credentials[credential.name] = value;
  }
  const port = parsePort(await io.ask(`Port [${opts.defaultPort}] `), opts.defaultPort);
  return { credentials, port, masterKey: opts.generateMasterKey() };
}

export interface FirstRunOptions extends WizardOptions {
  readonly env: MasterKeyEnv;
  /** `canShowMasterKey(process)` at the call site — is there anyone to show a key to? */
  readonly interactive: boolean;
  print(line: string): void;
  /** Set for a compiled install: ask for these provider keys instead of models. */
  readonly compiledCredentials: ReadonlyArray<CompiledCredential>;
}

export interface FirstRunResult {
  readonly state: StoreState;
  /** Pasted provider keys, still plaintext: the caller seals them before persisting `state`. */
  readonly credentials: Readonly<Record<string, string>>;
  /** True when the key was shown on a terminal; false when it was supplied. */
  readonly masterKeyDisplayed: boolean;
}

/**
 * THE WHOLE FIRST RUN, minus the terminal: resolve the master key, ask the
 * questions, build the state, and prove the key was captured. Lives here rather
 * than in `cli.ts` because the ORDER is the security property, and an order that
 * only exists inside a `#!/usr/bin/env node` file is an order no test can hold:
 *
 *   1. RESOLVE FIRST — before a single prompt. A run with no terminal and no
 *      `TOKEDEX_MASTER_KEY` fails immediately instead of blocking on a
 *      question nobody can answer.
 *   2. CONFIRM BEFORE THE CALLER PERSISTS — this returns a state to write only
 *      after the operator has re-entered the key. A failed confirmation throws,
 *      so there is nothing to save, and a re-run gets a fresh key. Confirming
 *      after the write would leave a config nobody has the master key for, and
 *      init never runs twice.
 *
 * The plaintext key never leaves this function: `state.config` carries only the
 * verifier.
 */
export async function runFirstRunInit(io: PromptIo, opts: FirstRunOptions): Promise<FirstRunResult> {
  const provisioning = resolveBootstrapMasterKey(opts.env, {
    interactive: opts.interactive,
    generate: opts.generateMasterKey,
    purpose: 'first-run',
  });

  const wizard = { generateMasterKey: () => provisioning.masterKey, defaultPort: opts.defaultPort };
  const answers = await runCompiledWizard(io, { ...wizard, credentials: opts.compiledCredentials });
  const state = buildCompiledStateFromAnswers(answers, opts.env);

  if (provisioning.requiresConfirmation) {
    await confirmMasterKeyRetained({ io, masterKey: provisioning.masterKey, print: opts.print, purpose: 'first-run' });
  }
  return { state, credentials: answers.credentials, masterKeyDisplayed: provisioning.requiresConfirmation };
}

function parsePort(value: string, fallback: number): number {
  const trimmed = value.trim();
  if (trimmed === '') return fallback;
  const parsed = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
    throw new GatewayError('Configuration', 'port must be an integer from 0 to 65535');
  }
  return parsed;
}
