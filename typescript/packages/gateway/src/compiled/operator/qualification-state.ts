import { createHash } from 'node:crypto';
import { GatewayError, type EnvSource } from '@tokedex/engine';
import { canonicalJson } from '../../canonical-json.js';
import type { StoreState } from '../../config/store-state.js';
import { fingerprintWithInstallKey } from '../../fingerprint-key.js';
import type { OperatorModelDeclaration } from './declarations.js';

export const OPERATOR_QUALIFICATION_PROFILE = 'operator-native-text-tools.v1';
export const OPERATOR_QUALIFICATION_SUITE = 'native-four-call.v1';

export const QUALIFICATION_FAILURES = ['missing_credential', 'upstream_auth', 'upstream_not_found', 'upstream_rate_limited', 'upstream_error', 'timeout', 'protocol_mismatch', 'cap_exceeded', 'cancelled', 'stale', 'incompatible', 'interrupted'] as const;
export const QUALIFICATION_CHECKS = ['history', 'streaming', 'function_call', 'function_result'] as const;
export type QualificationCheck = (typeof QUALIFICATION_CHECKS)[number];

/** Compact evidence contains no provider text, URL, credential, native JSON or tool arguments. */
export interface OperatorQualification {
  readonly status: 'pending' | 'testing' | 'failed' | 'enabled';
  readonly revision?: string;
  readonly credentialBinding?: string;
  readonly profile?: string;
  readonly suite?: string;
  readonly runId?: string;
  readonly capNanoUsd?: number;
  readonly completedAt?: number;
  readonly checks?: { readonly history: true; readonly streaming: true; readonly functionCall: true; readonly functionResult: true; readonly calls: 4 };
  readonly failure?: (typeof QUALIFICATION_FAILURES)[number];
  readonly failedCheck?: QualificationCheck;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Stored evidence is strict and independently rejectable, like its declaration. */
export function narrowOperatorQualification(value: unknown): OperatorQualification | string {
  if (!record(value) || Object.keys(value).some((key) => !['status', 'revision', 'credentialBinding', 'profile', 'suite', 'runId', 'capNanoUsd', 'completedAt', 'checks', 'failure', 'failedCheck'].includes(key))) return 'invalid qualification record';
  if (value['failedCheck'] !== undefined && !QUALIFICATION_CHECKS.includes(value['failedCheck'] as QualificationCheck)) return 'invalid failed check';
  if (value['failedCheck'] !== undefined && value['status'] !== 'failed') return 'failed check requires failed status';
  if (value['failure'] === 'protocol_mismatch' && value['failedCheck'] === undefined) return 'protocol mismatch requires its failed native check';
  const { status } = value;
  if (status === 'pending') return Object.keys(value).length === 1 ? { status } : 'pending qualification has unexpected evidence';
  if (status !== 'testing' && status !== 'failed' && status !== 'enabled') return 'invalid qualification status';
  if (typeof value['revision'] !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(value['revision'])
    || typeof value['credentialBinding'] !== 'string' || value['credentialBinding'].length > 160
    || typeof value['profile'] !== 'string' || value['profile'].length > 128 || typeof value['suite'] !== 'string' || value['suite'].length > 128
    || typeof value['runId'] !== 'string' || !/^[a-f0-9-]{36}$/u.test(value['runId'])
    || typeof value['capNanoUsd'] !== 'number' || !Number.isSafeInteger(value['capNanoUsd']) || value['capNanoUsd'] <= 0) return 'incomplete qualification identity';
  const identity = { revision: value['revision'], credentialBinding: value['credentialBinding'], profile: value['profile'], suite: value['suite'], runId: value['runId'], capNanoUsd: value['capNanoUsd'] };
  if (status === 'testing') return value['checks'] === undefined && value['completedAt'] === undefined && value['failure'] === undefined ? { status, ...identity } : 'testing qualification has unexpected evidence';
  if (typeof value['completedAt'] !== 'number' || !Number.isSafeInteger(value['completedAt']) || value['completedAt'] < 0) return 'qualification requires its completion time';
  if (status === 'failed') {
    const failure = value['failure'];
    return value['checks'] === undefined && QUALIFICATION_FAILURES.includes(failure as NonNullable<OperatorQualification['failure']>)
      ? { status, ...identity, completedAt: value['completedAt'], failure: failure as NonNullable<OperatorQualification['failure']>, ...(value['failedCheck'] === undefined ? {} : { failedCheck: value['failedCheck'] as QualificationCheck }) } : 'invalid failed qualification evidence';
  }
  const checks = value['checks'];
  if (value['failure'] !== undefined || !record(checks) || Object.keys(checks).length !== 5 || checks['history'] !== true || checks['streaming'] !== true
    || checks['functionCall'] !== true || checks['functionResult'] !== true || checks['calls'] !== 4) return 'qualification requires all four native checks';
  return { status, ...identity, completedAt: value['completedAt'], checks: { history: true, streaming: true, functionCall: true, functionResult: true, calls: 4 } };
}

/** Semantic identity excludes only server-owned test evidence; prices and discovery edits invalidate it. */
export function operatorDeclarationRevision(declaration: OperatorModelDeclaration): string {
  const { qualification: _qualification, ...semantic } = declaration;
  return `sha256:${createHash('sha256').update('tokedex-custom-model-declaration.v1\0').update(canonicalJson(semantic)).digest('hex')}`;
}

/** Custody generations never reset; environment changes use a keyed identity, never an offline-checkable secret hash. */
export function operatorCredentialBinding(declaration: OperatorModelDeclaration, state: StoreState, baseEnv: EnvSource, providerBinding?: () => string): string {
  const reference = declaration.credential;
  if (reference === undefined) return 'none';
  if ('provider' in reference || 'pool' in reference) return providerBinding?.() ?? 'provider:missing';
  if ('custody' in reference) return `custody:${state.credentialVersions?.[reference.custody] ?? 1}:${state.sealedKeys?.[reference.custody] === undefined ? 'missing' : 'present'}`;
  const secret = baseEnv[reference.environment];
  return typeof secret !== 'string' || secret === '' ? 'environment:missing' : `environment:${fingerprintWithInstallKey(`custom-model-qualification\0${reference.environment}\0${secret}`)}`;
}

export function operatorQualificationMatches(declaration: OperatorModelDeclaration, binding: string): boolean {
  const evidence = declaration.qualification;
  return evidence?.status === 'enabled' && evidence.revision === operatorDeclarationRevision(declaration) && evidence.credentialBinding === binding
    && evidence.profile === OPERATOR_QUALIFICATION_PROFILE && evidence.suite === OPERATOR_QUALIFICATION_SUITE && evidence.checks?.calls === 4;
}

/** The private candidate is admitted only for a currently persisted, exact testing claim. */
export function operatorQualificationRunMatches(declaration: OperatorModelDeclaration, binding: string, claim: { readonly runId: string; readonly revision: string }): boolean {
  const evidence = declaration.qualification;
  return declaration.price !== undefined && evidence?.status === 'testing' && evidence.runId === claim.runId && evidence.revision === claim.revision
    && evidence.revision === operatorDeclarationRevision(declaration) && evidence.credentialBinding === binding
    && evidence.profile === OPERATOR_QUALIFICATION_PROFILE && evidence.suite === OPERATOR_QUALIFICATION_SUITE;
}

/** A run claims exactly this revision; a duplicate or concurrent request never earns another suite. */
export function startOperatorQualification(declaration: OperatorModelDeclaration, input: { readonly revision: string; readonly credentialBinding: string; readonly runId: string; readonly capNanoUsd: number }): OperatorModelDeclaration {
  if (declaration.qualification?.status === 'testing') throw new GatewayError('BadRequest', 'custom model qualification is already running');
  if (operatorDeclarationRevision(declaration) !== input.revision) throw new GatewayError('BadRequest', 'custom model declaration changed; reload before testing');
  if (declaration.price === undefined) throw new GatewayError('BadRequest', 'qualification requires endpoint-specific prices or explicit free');
  const candidate = narrowOperatorQualification({ status: 'testing', ...input, profile: OPERATOR_QUALIFICATION_PROFILE, suite: OPERATOR_QUALIFICATION_SUITE });
  if (typeof candidate === 'string') throw new GatewayError('BadRequest', candidate);
  return { ...declaration, qualification: candidate };
}

/** Only the exact run may activate; an edit, rotation or profile update invalidates its evidence. */
export function finishOperatorQualification(declaration: OperatorModelDeclaration, input: { readonly runId: string; readonly credentialBinding: string; readonly completedAt: number; readonly failure?: OperatorQualification['failure']; readonly failedCheck?: QualificationCheck }): OperatorModelDeclaration {
  const previous = declaration.qualification;
  if (previous?.status !== 'testing' || previous.runId !== input.runId) throw new GatewayError('BadRequest', 'custom model qualification run is no longer current');
  const stale = previous.revision !== operatorDeclarationRevision(declaration) || previous.credentialBinding !== input.credentialBinding
    || previous.profile !== OPERATOR_QUALIFICATION_PROFILE || previous.suite !== OPERATOR_QUALIFICATION_SUITE;
  const failure = stale ? 'stale' : input.failure;
  const qualification = narrowOperatorQualification({ ...previous, status: failure === undefined ? 'enabled' : 'failed', completedAt: input.completedAt,
    ...(failure === undefined ? { checks: { history: true, streaming: true, functionCall: true, functionResult: true, calls: 4 } } : { failure, ...(!stale && input.failedCheck !== undefined ? { failedCheck: input.failedCheck } : {}) }) });
  if (typeof qualification === 'string') throw new GatewayError('BadRequest', qualification);
  return { ...declaration, qualification };
}
