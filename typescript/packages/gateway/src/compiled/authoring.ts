import { compileProviderConfiguration } from '@tokedex/provider-configuration/compiler';
import { assertSecretFreeSealedArtifacts } from '@tokedex/provider-configuration/artifact-digests';
import { validateModelMetadataArtifact } from '@tokedex/provider-configuration/model-metadata';
import {
  AdapterRegistrySnapshotSchema,
  BehaviorContractRegistrySnapshotSchema,
  CatalogueArtifactSchema,
  ModelGroupStrategyRegistrySnapshotSchema,
  ProjectionContractRegistrySnapshotSchema,
  RoutingStrategyRegistrySnapshotSchema,
  TenantConfigurationSchema,
  type CompiledProviderConfiguration,
} from '@tokedex/provider-configuration/schemas';
import { derivedOnce, freezeJson, isFrozenJson, type UpstreamCapabilityAuthority } from '@tokedex/provider-configuration';
import { GatewayError } from '@tokedex/engine';
import { isDeepStrictEqual } from 'node:util';
import { isObject } from '../config/parse.js';

/**
 * The complete source closure for one compiled authority. Mutable gateway
 * stores derive this snapshot from reviewed inputs and sparse admin intent;
 * callers must not edit their persisted closure independently.
 *
 * Compiled output is deliberately absent from storage. Activation compiles
 * these sealed sources or reuses their exact lifecycle-owned preparation.
 * Admission of this closure still
 * belongs to the installed trusted-composition boundary: compilation proves
 * internal consistency, not that a newly resealed registry is approved here.
 */
export interface CompiledGatewayAuthoring {
  readonly schemaVersion: 'compiled-gateway-authoring.v1';
  readonly catalogue: unknown;
  readonly tenantConfiguration: unknown;
  readonly adapterRegistry: unknown;
  readonly behaviorContractRegistry: unknown;
  readonly projectionContractRegistry: unknown;
  readonly routingStrategyRegistry: unknown;
  /** The sealed strategies the tenant's ModelGroups compile against; absent from a closure that predates them. */
  readonly modelGroupStrategyRegistry?: unknown;
  /** The reviewed facts cost and quality ModelGroups rank by; present with the strategy registry. */
  readonly modelMetadata?: unknown;
}

const OPTIONAL_AUTHORING_KEYS = ['modelGroupStrategyRegistry', 'modelMetadata'] as const;

const AUTHORING_KEYS = [
  'schemaVersion',
  'catalogue',
  'tenantConfiguration',
  'adapterRegistry',
  'behaviorContractRegistry',
  'projectionContractRegistry',
  'routingStrategyRegistry',
] as const;

export interface InstalledMemberRoots {
  readonly catalogueDigest: string;
  readonly tenantDigest: string;
  readonly members: readonly string[];
  readonly copies: ReadonlySet<string>;
}

interface BuildCompiledAuthoring {
  readonly authoring: CompiledGatewayAuthoring;
  readonly compiled: CompiledProviderConfiguration;
}

let buildCompiled: BuildCompiledAuthoring | undefined;

/**
 * Take the package build's proof that `authoring` compiles to exactly
 * `compiled`. Only the installed authority calls this, for the installed
 * authoring and document, and only when the build recorded that proof.
 */
export function takeBuildCompiledAuthoring(proved: BuildCompiledAuthoring): void {
  buildCompiled = Object.freeze({ ...proved });
}

interface InstalledCapabilities {
  readonly behaviorRegistryDigest: string;
  readonly adapterRegistryDigest: string;
  readonly authority: () => UpstreamCapabilityAuthority;
}

let installedCapabilities: InstalledCapabilities | undefined;

/**
 * Take the installed capability authority. It is built from the installed
 * behavior and adapter registries exactly as the compiler builds one from a
 * closure's own, so a closure sealing those same registries compiles to the
 * same document under it, and the compiler's validation of that document is
 * then the proof installed admission asks for: one validation, not two. Only
 * the installed authority calls this.
 */
export function takeInstalledCapabilityAuthority(capabilities: InstalledCapabilities): void {
  installedCapabilities = Object.freeze({ ...capabilities });
}

// The compiler verifies each sealed registry against its declared digest before it reads one.
function capabilitiesFor(authoring: CompiledGatewayAuthoring): UpstreamCapabilityAuthority | undefined {
  const declared = (document: unknown) => isObject(document) ? document['contentDigest'] : undefined;
  return installedCapabilities !== undefined && declared(authoring.behaviorContractRegistry) === installedCapabilities.behaviorRegistryDigest
    && declared(authoring.adapterRegistry) === installedCapabilities.adapterRegistryDigest ? installedCapabilities.authority() : undefined;
}

/**
 * Parse the durable source closure, then prove it by compiling it from
 * scratch. A closure whose whole content is the one the package build
 * compiled is that closure, so it takes the build's result: compiling is a
 * pure function of the closure, and member-only roots only lift a refusal, so
 * a closure that compiles without them compiles to the same document with them.
 */
export function compileStoredAuthoring(value: unknown, roots?: InstalledMemberRoots): CompiledProviderConfiguration {
  const authoring = narrowCompiledGatewayAuthoring(value);
  if (buildCompiled !== undefined && isDeepStrictEqual(authoring, buildCompiled.authoring)) {
    return isFrozenJson(buildCompiled.compiled) ? buildCompiled.compiled : structuredClone(buildCompiled.compiled);
  }
  // The compiler is the schema authority for every nested source document;
  // this boundary intentionally receives JSON-shaped unknown values from disk.
  return compileProviderConfiguration(authoring as Parameters<typeof compileProviderConfiguration>[0], capabilitiesFor(authoring),
    roots !== undefined && parsedDocument(CatalogueArtifactSchema, authoring.catalogue).contentDigest === roots.catalogueDigest ? roots.copies : undefined);
}

/**
 * Store-bound validation. A source closure is durable only if it can compile
 * from its sealed documents now; startup gets the same proof through the read
 * path before it can construct provider custody.
 */
export function validateStoredAuthoring(value: unknown, roots?: InstalledMemberRoots): void {
  compileStoredAuthoring(value, roots);
}

const SEALED_DOCUMENTS = [
  ['catalogue', 'catalogue.v1', CatalogueArtifactSchema],
  ['tenantConfiguration', 'tenant-configuration.v1', TenantConfigurationSchema],
  ['adapterRegistry', 'adapter-registry-snapshot.v1', AdapterRegistrySnapshotSchema],
  ['behaviorContractRegistry', 'behavior-contract-registry-snapshot.v1', BehaviorContractRegistrySnapshotSchema],
  ['projectionContractRegistry', 'projection-contract-registry-snapshot.v1', ProjectionContractRegistrySnapshotSchema],
  ['routingStrategyRegistry', 'routing-strategy-registry-snapshot.v1', RoutingStrategyRegistrySnapshotSchema],
] as const;

/**
 * Prove only what the document owes about itself: each sealed source parses,
 * carries no secret, and matches its own digest.
 *
 * Deliberately weaker than `validateStoredAuthoring`. Whether a self-consistent
 * closure is still ADMITTED belongs to the installed reviewed authority, which
 * moves with the package — so making admission a precondition for reading the
 * file at all would make an ordinary package upgrade unreadable rather than
 * upgradable, with the operator's tenant locked inside.
 */
export function assertStoredAuthoringIntegrity(value: unknown): void {
  derivedOnce(value, 'stored-authoring-integrity', () => { assertAuthoringIntegrity(value); });
}

function assertAuthoringIntegrity(value: unknown): void {
  const authoring = narrowCompiledGatewayAuthoring(value);
  for (const [key, domain, schema] of SEALED_DOCUMENTS) {
    assertSecretFreeSealedArtifacts([[domain, parsedDocument<ReturnType<typeof schema.parse>>(schema, authoring[key])]]);
  }
  if (authoring.modelGroupStrategyRegistry !== undefined) {
    assertSecretFreeSealedArtifacts([['model-group-strategy-registry-snapshot.v1',
      parsedDocument(ModelGroupStrategyRegistrySnapshotSchema, authoring.modelGroupStrategyRegistry)]]);
  }
  if (authoring.modelMetadata !== undefined) validateModelMetadataArtifact(authoring.modelMetadata);
}

/** A closure's document as its schema reads it: parsed once for a frozen document, whose readers share a frozen result. */
export function parsedDocument<Parsed>(schema: { parse(value: unknown): Parsed }, document: unknown): Parsed {
  return isFrozenJson(document) ? derivedOnce(document, schema, () => freezeJson(schema.parse(document))) : schema.parse(document);
}

/** Freeze a closure the caller owns, and each document in it, so what one start or edit proves of them is proved once. */
export function freezeAuthoring<Authoring extends object>(authoring: Authoring): Authoring {
  for (const document of Object.values(authoring)) freezeJson(document);
  return freezeJson(authoring);
}

export function narrowCompiledGatewayAuthoring(value: unknown): CompiledGatewayAuthoring {
  if (!isObject(value)) throw new GatewayError('Configuration', 'compiled authoring must be an object');
  const unexpected = Object.keys(value).filter((key) =>
    !AUTHORING_KEYS.includes(key as typeof AUTHORING_KEYS[number]) && !OPTIONAL_AUTHORING_KEYS.includes(key as typeof OPTIONAL_AUTHORING_KEYS[number]));
  if (unexpected.length > 0) throw new GatewayError('Configuration', 'compiled authoring has an unexpected field');
  if (value['schemaVersion'] !== 'compiled-gateway-authoring.v1') {
    throw new GatewayError('Configuration', 'compiled authoring schemaVersion must be "compiled-gateway-authoring.v1"');
  }
  for (const key of AUTHORING_KEYS.slice(1)) {
    if (value[key] === undefined) throw new GatewayError('Configuration', `compiled authoring requires "${key}"`);
  }
  return value as unknown as CompiledGatewayAuthoring;
}
