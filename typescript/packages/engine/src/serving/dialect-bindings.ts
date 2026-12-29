import type { CanonicalResponseRequest, ModelInvocationResult, SensitiveValueRegistry } from '@tokedex/core/ir';
import type { CompiledInputTokenCount } from '../groups/approved-groups.js';
import type { CompiledDiscoveryContext } from '../host/execution-context.js';
import type { CompiledGroupRoute, CompiledGroupInventory, CompiledModelGroupInventory } from '../host/inventory-types.js';
import type { CompiledEngine } from '../engine.js';
import { GatewayError } from '../contracts/errors.js';
import { operatorRoute } from '../groups/operator-route.js';

/**
 * Trusted code for one installed public HTTP dialect.  A host passes this
 * explicitly alongside the exact public projection identity; it is never
 * inferred from a provider, deployment, or model. Each host encodes its own
 * public errors, so no error shape enters here.
 */
export interface CompiledPublicCodec {
  decode(body: unknown, ingress?: CompiledRouteIngress, headers?: Headers, sensitiveValues?: SensitiveValueRegistry): CanonicalResponseRequest;
  /** `request` is the admitted request, for egress that depends on what it asked for. */
  encode(result: ModelInvocationResult, publicModel: string, request?: CanonicalResponseRequest, providerDialectId?: string): unknown;
  /**
   * Native stream framing for this exact installed public protocol. Stream
   * packets already contain exact frames from the trusted Engine projection;
   * a host only validates and writes them.
   */
  stream?: {
    readonly contentType: string;
  };
  /**
   * Token counting on this binding's count routes, which a binding that
   * installs one must provide. `encode` writes the dialect's count response;
   * `decode` reads a count body whose grammar differs from the request's, and
   * without it a count body is decoded as a request.
   */
  count?: {
    decode?(body: unknown, ingress?: CompiledRouteIngress, headers?: Headers, sensitiveValues?: SensitiveValueRegistry): CanonicalResponseRequest;
    encode(count: Pick<CompiledInputTokenCount, 'inputTokens'>): unknown;
  };
}

/**
 * A closed route grammar keeps URL authority inspectable at gateway construction.
 * Model templates admit one atom or one maker/model pair, raw or canonically
 * percent encoded; arbitrary matchers cannot enter the installed plan.
 */
export type DialectRoute =
  | {
    readonly kind: 'literal';
    readonly path: string;
  }
  | {
    readonly kind: 'single-model-segment';
    readonly prefix: string;
    readonly suffix: string;
    readonly query: 'none' | 'alt-sse';
    readonly stream: boolean;
    readonly semanticOperationId: string;
    readonly nativeOperationId: string;
    /**
     * This buffered route also answers `<prefix><model><countSuffix>`, as
     * Google's `:countTokens` sits beside `:generateContent`, counting the
     * input tokens the route would send instead of serving it. Only a
     * buffered route without a query declares one.
     */
    readonly countSuffix?: string;
  };

/** Immutable metadata admitted by a closed route fact before Engine resolution. */
export interface CompiledRouteIngress {
  readonly publicModelId: string;
  readonly stream: boolean;
  readonly semanticOperationId: string;
  readonly nativeOperationId: string;
  readonly requestContractId: string;
}

/**
 * Installed HTTP authority for one exact compiled public projection.  This is
 * code-owned gateway configuration, deliberately independent of provider/model
 * identities and of the portable compiled provider artifact.
 */
export interface DialectBinding {
  readonly clientDialectId: string;
  readonly projectionContractId: string;
  readonly projectionContractVersion: string;
  readonly trustedProjectionImplementationId: string;
  readonly trustedProjectionImplementationVersion: string;
  /** Exact additional projections sharing this same installed HTTP codec and routes. */
  readonly projectionVariants?: readonly Pick<DialectBinding, 'projectionContractId' | 'projectionContractVersion' | 'trustedProjectionImplementationId' | 'trustedProjectionImplementationVersion'>[];
  readonly method: 'POST';
  /** Legacy literal route spelling. New bindings should declare `routes`. */
  readonly path?: string;
  /** Explicit closed route authority. Omission means the legacy literal `path`. */
  readonly routes?: readonly DialectRoute[];
  /** Public credential carrier for this exact client dialect. */
  readonly authentication?: 'authorization-bearer' | 'authorization-bearer-or-x-api-key' | 'x-goog-api-key';
  readonly codec: CompiledPublicCodec;
  /**
   * This client dialect admits Responses continuation. The sealed selected
   * Group operation, not this binding, chooses provider-handle preservation or
   * canonical-history replay.
   */
  readonly continuation?: {
    readonly kind: 'responses';
  };
  /**
   * Each literal route also answers `<path>/count_tokens`, counting the input
   * tokens that route would send instead of serving it. A template route
   * declares its own count route (`countSuffix`).
   */
  readonly countTokens?: true;
}

export interface DialectRouteMatch {
  readonly binding: DialectBinding;
  readonly ingress?: CompiledRouteIngress;
  /**
   * A model-segment route whose URL model resolves to no single routeable
   * Group. The route is still this binding's, so the gateway answers it in the
   * binding's own error shape after authentication.
   */
  readonly unresolvedModel?: { readonly publicModelId: string; readonly reason: 'not_served' | 'ambiguous' };
  /** The route counts the request's input tokens; it never serves it. */
  readonly countTokens?: true;
}

export type GroupGatewayStatus = 'routeable' | 'unsupported_by_gateway' | 'disabled';

export interface GatewayGroupInventory extends CompiledGroupInventory {
  readonly gatewayStatus: GroupGatewayStatus;
}

/**
 * A ModelGroup dialect is routeable only when this gateway installs a binding
 * that admits every candidate Group on it; a gateway never serves one with a
 * member silently dropped.
 */
export interface GatewayModelGroupInventory extends CompiledModelGroupInventory {
  readonly gatewayStatus: GroupGatewayStatus;
  /** Candidates no installed binding admits here; any one makes the dialect `unsupported_by_gateway`. */
  readonly unboundCandidateGroupIds: readonly string[];
}

type GatewayGroupRoute = Omit<GatewayGroupInventory, 'available' | 'nativeBatch'>;
type GatewayModelGroupRoute = Omit<GatewayModelGroupInventory, 'available' | 'nativeBatch' | 'readiness' | 'unavailableReason'>;

const COUNT_TOKENS_SUFFIX = '/count_tokens';

function bindingKey(binding: DialectBinding): string {
  return [
    binding.clientDialectId,
    binding.projectionContractId,
    binding.projectionContractVersion,
    binding.trustedProjectionImplementationId,
    binding.trustedProjectionImplementationVersion,
  ].join('\0');
}

function groupKey(group: CompiledGroupRoute): string {
  return [
    group.clientDialectId,
    group.projectionContractId,
    group.projectionContractVersion,
    group.trustedProjectionImplementationId,
    group.trustedProjectionImplementationVersion,
  ].join('\0');
}

function dialectKey(value: Pick<DialectBinding, 'clientDialectId'>): string {
  return value.clientDialectId;
}

function codeUnitCompare(left: string, right: string): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const difference = left.charCodeAt(index) - right.charCodeAt(index);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}

/** Capture codec methods once. Their original receiver stays available for deliberate codec state, not later table replacement. */
function routesFor(binding: DialectBinding): readonly DialectRoute[] {
  if (binding.routes === undefined) {
    if (binding.path === undefined) throw new GatewayError('Configuration', 'gateway binding must declare a route');
    return Object.freeze([Object.freeze({ kind: 'literal' as const, path: binding.path })]);
  }
  if (binding.path !== undefined) throw new GatewayError('Configuration', 'gateway binding cannot declare both path and routes');
  if (!Array.isArray(binding.routes) || binding.routes.length === 0) throw new GatewayError('Configuration', 'gateway binding routes must be a non-empty array');
  return Object.freeze(binding.routes.map((route) => {
    if (route.kind === 'literal') return Object.freeze({ kind: 'literal' as const, path: route.path });
    if (route.kind !== 'single-model-segment') throw new GatewayError('Configuration', 'gateway route kind is invalid');
    return Object.freeze({
      kind: 'single-model-segment' as const,
      prefix: route.prefix,
      suffix: route.suffix,
      query: route.query,
      stream: route.stream,
      semanticOperationId: route.semanticOperationId,
      nativeOperationId: route.nativeOperationId,
      ...(route.countSuffix === undefined ? {} : { countSuffix: route.countSuffix }),
    });
  }));
}

function validLiteralPath(path: string): boolean {
  return path.startsWith('/') && !path.includes('?') && !path.includes('#');
}

function validSuffix(suffix: unknown): boolean {
  return typeof suffix === 'string' && suffix.length > 0 && !suffix.includes('/') && !suffix.includes('?') && !suffix.includes('#');
}

function validTemplate(route: Extract<DialectRoute, { readonly kind: 'single-model-segment' }>): boolean {
  return validLiteralPath(route.prefix)
    && route.prefix.endsWith('/')
    && validSuffix(route.suffix)
    && (route.query === 'none' || route.query === 'alt-sse')
    && typeof route.stream === 'boolean'
    && /^[-._~A-Za-z0-9]+$/u.test(route.semanticOperationId)
    && /^[-._~A-Za-z0-9]+$/u.test(route.nativeOperationId)
    && route.semanticOperationId.length > 0
    && route.nativeOperationId.length > 0;
}

/** A count route counts what one buffered request would send, so a stream or query never selects it. */
function validCountSuffix(route: Extract<DialectRoute, { readonly kind: 'single-model-segment' }>): boolean {
  return route.countSuffix === undefined
    || (validSuffix(route.countSuffix) && route.countSuffix !== route.suffix && !route.stream && route.query === 'none');
}

function routeIdentity(route: DialectRoute): readonly string[] {
  return route.kind === 'literal'
    ? ['literal', route.path]
    : ['single-model-segment', route.prefix, route.suffix, route.query, String(route.stream), route.semanticOperationId, route.nativeOperationId, route.countSuffix ?? ''];
}

/** The count route a template route declares: its own facts, at its count suffix. */
function countRouteOf(route: TemplateRoute): TemplateRoute | undefined {
  if (route.countSuffix === undefined) return undefined;
  return Object.freeze({
    kind: 'single-model-segment' as const,
    prefix: route.prefix,
    suffix: route.countSuffix,
    query: route.query,
    stream: route.stream,
    semanticOperationId: route.semanticOperationId,
    nativeOperationId: route.nativeOperationId,
  });
}

/**
 * Decode one canonical public URL-model address, without inferring an identity.
 * Hosts use the same grammar for model metadata and installed method routes;
 * callers must still resolve the result against their exact admitted authority.
 */
export function decodePublicModelPath(encoded: string): string | undefined {
  if (encoded.length === 0) return undefined;
  try {
    const decoded = decodeURIComponent(encoded);
    // A maker/model address may arrive as one encoded atom or the two path
    // components Google SDKs emit. Keep native atoms too, but reject deeper
    // paths, dot segments, other delimiters and a second decode pass.
    if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)?$/u.test(decoded)
      || decoded.split('/').some((segment) => segment === '.' || segment === '..')
      || (encodeURIComponent(decoded) !== encoded && decoded !== encoded)) return undefined;
    return decoded;
  } catch {
    return undefined;
  }
}

function decodeTemplateModel(route: Extract<DialectRoute, { readonly kind: 'single-model-segment' }>, path: string): string | undefined {
  if (!path.startsWith(route.prefix) || !path.endsWith(route.suffix)) return undefined;
  return decodePublicModelPath(path.slice(route.prefix.length, path.length - route.suffix.length));
}

function bindingAdmitsGroup(binding: DialectBinding, group: CompiledGroupRoute): boolean {
  return (binding.routes ?? []).some((route) => {
    if (route.kind === 'literal') return true;
    if (route.semanticOperationId !== group.semanticOperationId || route.nativeOperationId !== group.nativeOperationId) return false;
    const path = `${route.prefix}${encodeURIComponent(group.publicModelId)}${route.suffix}`;
    return decodeTemplateModel(route, path) === group.publicModelId;
  });
}

function queryOverlaps(left: DialectRoute, right: DialectRoute): boolean {
  if (left.kind === 'literal' || right.kind === 'literal') return true;
  return left.query === right.query;
}

function overlaps(left: DialectRoute, right: DialectRoute): boolean {
  if (!queryOverlaps(left, right)) return false;
  if (left.kind === 'literal' && right.kind === 'literal') return left.path === right.path;
  if (left.kind === 'literal' && right.kind === 'single-model-segment') return decodeTemplateModel(right, left.path) !== undefined;
  if (right.kind === 'literal' && left.kind === 'single-model-segment') return decodeTemplateModel(left, right.path) !== undefined;
  const leftTemplate = left as Extract<DialectRoute, { readonly kind: 'single-model-segment' }>;
  const rightTemplate = right as Extract<DialectRoute, { readonly kind: 'single-model-segment' }>;
  const prefix = leftTemplate.prefix.length >= rightTemplate.prefix.length ? leftTemplate.prefix : rightTemplate.prefix;
  const suffix = leftTemplate.suffix.length >= rightTemplate.suffix.length ? leftTemplate.suffix : rightTemplate.suffix;
  if (!prefix.startsWith(leftTemplate.prefix) || !prefix.startsWith(rightTemplate.prefix)
    || !suffix.endsWith(leftTemplate.suffix) || !suffix.endsWith(rightTemplate.suffix)) return false;
  // Every common path must contain these fixed ends. They cannot overlap:
  // prefixes end in / and suffixes contain none. A safe atom between them is
  // a witness whenever any middle is possible: extra model components cannot
  // repair an invalid fixed end. Decode both witnesses to enforce the same
  // component count, encoding and dot-segment rules as request admission.
  const witness = `${prefix}model${suffix}`;
  return decodeTemplateModel(leftTemplate, witness) !== undefined && decodeTemplateModel(rightTemplate, witness) !== undefined;
}

function snapshotBinding(binding: DialectBinding): DialectBinding {
  const codec = binding.codec;
  const decode = codec.decode;
  const encode = codec.encode;
  const stream = codec.stream;
  const streamContentType = stream?.contentType;
  if (
    typeof decode !== 'function' || typeof encode !== 'function' ||
    (stream !== undefined && (
      typeof streamContentType !== 'string' || streamContentType.length === 0 ||
      /[\u0000-\u001f\u007f]/.test(streamContentType)
    ))
  ) {
    throw new GatewayError('Configuration', 'gateway binding codec must provide callable encode/decode functions');
  }
  const capture = <Receiver extends object, Args extends unknown[], Result>(receiver: Receiver, method: (...args: Args) => Result) => Object.freeze(
    (...args: Args): Result => Reflect.apply(method, receiver, args),
  );
  const routes = routesFor(binding);
  for (const route of routes) {
    if (route.kind === 'literal' && !validLiteralPath(route.path)) {
      throw new GatewayError('Configuration', 'gateway binding path must be an absolute literal path');
    }
    if (route.kind === 'single-model-segment' && !validTemplate(route)) {
      throw new GatewayError('Configuration', 'gateway template route is invalid');
    }
    if (route.kind === 'single-model-segment' && !validCountSuffix(route)) {
      throw new GatewayError('Configuration', 'gateway template count route must sit beside a buffered route without a query');
    }
  }
  if (binding.authentication !== undefined && binding.authentication !== 'authorization-bearer' && binding.authentication !== 'authorization-bearer-or-x-api-key' && binding.authentication !== 'x-goog-api-key') {
    throw new GatewayError('Configuration', 'gateway binding authentication is invalid');
  }
  if (binding.countTokens !== undefined && (binding.countTokens !== true || !routes.some((route) => route.kind === 'literal'))) {
    throw new GatewayError('Configuration', 'gateway count route needs a literal route to count for');
  }
  const count = codec.count;
  const countDecode = count?.decode;
  const countEncode = count?.encode;
  if (count !== undefined && (typeof countEncode !== 'function' || (countDecode !== undefined && typeof countDecode !== 'function'))) {
    throw new GatewayError('Configuration', 'gateway binding count codec must provide a callable encode and, if any, decode');
  }
  const counts = binding.countTokens === true || routes.some((route) => route.kind === 'single-model-segment' && route.countSuffix !== undefined);
  if (counts && count === undefined) {
    throw new GatewayError('Configuration', 'gateway count route needs a count codec');
  }
  return Object.freeze({
    clientDialectId: binding.clientDialectId,
    projectionContractId: binding.projectionContractId,
    projectionContractVersion: binding.projectionContractVersion,
    trustedProjectionImplementationId: binding.trustedProjectionImplementationId,
    trustedProjectionImplementationVersion: binding.trustedProjectionImplementationVersion,
    ...(binding.projectionVariants === undefined ? {} : { projectionVariants: Object.freeze(binding.projectionVariants.map((variant) => Object.freeze({
      projectionContractId: variant.projectionContractId,
      projectionContractVersion: variant.projectionContractVersion,
      trustedProjectionImplementationId: variant.trustedProjectionImplementationId,
      trustedProjectionImplementationVersion: variant.trustedProjectionImplementationVersion,
    }))) }),
    method: binding.method,
    routes,
    ...(binding.authentication === undefined ? {} : { authentication: binding.authentication }),
    ...(binding.continuation === undefined ? {} : { continuation: Object.freeze({ kind: binding.continuation.kind }) }),
    ...(binding.countTokens === undefined ? {} : { countTokens: true as const }),
    codec: Object.freeze({
      decode: capture(codec, decode),
      encode: capture(codec, encode),
      ...(stream === undefined ? {} : { stream: Object.freeze({ contentType: streamContentType as string }) }),
      ...(count === undefined ? {} : { count: Object.freeze({
        ...(countDecode === undefined ? {} : { decode: capture(count, countDecode) }),
        encode: capture(count, countEncode!),
      }) }),
    }),
  });
}

type TemplateRoute = Extract<DialectRoute, { readonly kind: 'single-model-segment' }>;

/** What a URL selects from the installed routes alone, before any model is resolved. */
export interface DialectRouteSelection {
  readonly binding: DialectBinding;
  /** The model a template route's segment names, which the plan resolves against the authority. */
  readonly template?: { readonly route: TemplateRoute; readonly publicModelId: string };
  /** The route counts the request's input tokens; it never serves it. */
  readonly countTokens?: true;
}

/** One installed template route, a declared count route included. */
export interface DialectTemplateRoute {
  readonly binding: DialectBinding;
  readonly route: TemplateRoute;
  /** The route counts the request's input tokens; it never serves it. */
  readonly countTokens?: true;
}

/** A count route's response body in the binding's own dialect, which every host writes the same way. */
export function encodeCompiledTokenCount(binding: DialectBinding, counted: Pick<CompiledInputTokenCount, 'inputTokens'>): unknown {
  const count = binding.codec.count;
  if (count === undefined) throw new GatewayError('Configuration', 'gateway binding has no count codec');
  return count.encode({ inputTokens: counted.inputTokens });
}

/**
 * The installed HTTP routes, built from the bindings alone. It needs no
 * Engine, so a host that builds one per request can recognise a route first.
 */
export class DialectRouteTable {
  /**
   * The installed route and projection set as sorted rows, never codec code.
   * A host digests these to name its HTTP surface.
   */
  readonly routeAuthority: readonly (readonly string[])[];
  readonly #bindings: ReadonlyMap<string, DialectBinding>;
  readonly #literals: ReadonlyMap<string, DialectRouteSelection>;
  readonly #templates: readonly DialectTemplateRoute[];

  constructor(bindings: readonly DialectBinding[]) {
    const installed = new Map<string, DialectBinding>();
    const literals = new Map<string, DialectRouteSelection>();
    const routes: { readonly binding: DialectBinding; readonly route: DialectRoute; readonly countTokens?: true }[] = [];
    for (const binding of bindings) {
      const snapshot = snapshotBinding(binding);
      const key = bindingKey(snapshot);
      if (installed.has(key)) throw new GatewayError('Configuration', 'gateway has duplicate exact dialect binding');
      const install = (candidateRoute: DialectRoute, countTokens: boolean) => {
        for (const existing of routes) {
          if (existing.binding.method === snapshot.method && existing.route.kind === 'literal' && candidateRoute.kind === 'literal' && existing.route.path === candidateRoute.path) {
            throw new GatewayError('Configuration', 'gateway has duplicate HTTP route bindings');
          }
          if (existing.binding.method === snapshot.method && overlaps(existing.route, candidateRoute)) {
            throw new GatewayError('Configuration', 'gateway has overlapping HTTP route bindings');
          }
        }
        const counting = countTokens ? { countTokens: true as const } : {};
        routes.push(Object.freeze({ binding: snapshot, route: candidateRoute, ...counting }));
        if (candidateRoute.kind === 'literal') literals.set(`${snapshot.method}\0${candidateRoute.path}`, Object.freeze({ binding: snapshot, ...counting }));
      };
      for (const candidateRoute of snapshot.routes ?? []) {
        install(candidateRoute, false);
        if (snapshot.countTokens === true && candidateRoute.kind === 'literal') {
          install(Object.freeze({ kind: 'literal' as const, path: `${candidateRoute.path}${COUNT_TOKENS_SUFFIX}` }), true);
        }
        const countRoute = candidateRoute.kind === 'single-model-segment' ? countRouteOf(candidateRoute) : undefined;
        if (countRoute !== undefined) install(countRoute, true);
      }
      installed.set(key, snapshot);
      for (const variant of snapshot.projectionVariants ?? []) {
        const { projectionVariants: _variants, ...base } = snapshot;
        const paired = Object.freeze({ ...base, ...variant });
        const variantKey = bindingKey(paired);
        if (installed.has(variantKey)) throw new GatewayError('Configuration', 'gateway has duplicate exact dialect binding');
        installed.set(variantKey, paired);
      }
    }
    this.#bindings = installed;
    this.#literals = literals;
    this.#templates = Object.freeze(routes.filter((entry): entry is DialectTemplateRoute => entry.route.kind === 'single-model-segment'));
    this.routeAuthority = Object.freeze([...installed.values()]
      .map((binding) => Object.freeze([
        binding.clientDialectId,
        binding.projectionContractId, binding.projectionContractVersion,
        binding.trustedProjectionImplementationId, binding.trustedProjectionImplementationVersion,
        binding.method, ...(binding.routes ?? []).flatMap(routeIdentity), binding.authentication ?? 'authorization-bearer', binding.continuation?.kind ?? '',
        binding.countTokens === true ? 'count-tokens' : '',
      ]))
      .sort((left, right) => codeUnitCompare(left.join('\0'), right.join('\0'))));
    Object.freeze(this);
  }

  /** Every installed exact projection, each variant paired with its binding's codec and routes. */
  bindings(): readonly DialectBinding[] { return [...this.#bindings.values()]; }

  bindingFor(group: CompiledGroupRoute): DialectBinding | undefined {
    return this.#bindings.get(groupKey(group));
  }

  /** Every installed template route, each declared count route after the route it counts for. */
  templates(): readonly DialectTemplateRoute[] { return this.#templates; }

  select(method: string, url: URL): DialectRouteSelection | undefined {
    const literal = this.#literals.get(`${method}\0${url.pathname}`);
    if (literal !== undefined) return literal;
    for (const { binding, route, countTokens } of this.#templates) {
      if (binding.method !== method) continue;
      const publicModelId = decodeTemplateModel(route, url.pathname);
      if (publicModelId === undefined) continue;
      if ((route.query === 'none' && url.search !== '') || (route.query === 'alt-sse' && url.search !== '?alt=sse')) continue;
      return Object.freeze({ binding, template: Object.freeze({ route, publicModelId }), ...(countTokens === true ? { countTokens } : {}) });
    }
    return undefined;
  }
}

/** Immutable route snapshot a host builds from one admitted Engine revision. */
export class DialectRoutePlan {
  /** The table's sorted route authority rows. */
  readonly routeAuthority: readonly (readonly string[])[];
  readonly #table: DialectRouteTable;
  readonly admittedGroups: readonly GatewayGroupRoute[];
  readonly admittedModelGroups: readonly GatewayModelGroupRoute[];
  readonly #engine: CompiledEngine;

  /** A host that recognises routes before it has an Engine passes its table, so bindings are snapshotted once. */
  constructor(engine: CompiledEngine, bindings: readonly DialectBinding[] | DialectRouteTable) {
    this.#engine = engine;
    const table = bindings instanceof DialectRouteTable ? bindings : new DialectRouteTable(bindings);
    this.#table = table;
    this.routeAuthority = table.routeAuthority;
    const selectedDialects = new Set(table.bindings().map(dialectKey));
    const { groups: inventory, modelGroups } = engine.routes();
    for (const group of inventory) {
      if (group.enabled && selectedDialects.has(dialectKey(group)) && table.bindingFor(group) === undefined) {
        throw new GatewayError('Configuration', "gateway's selected dialect has an unpaired projection binding");
      }
    }
    this.admittedGroups = Object.freeze(inventory.map((group) => Object.freeze({
      ...group,
      gatewayStatus: !group.enabled ? 'disabled' : (() => {
        const binding = table.bindingFor(group);
        return binding !== undefined && bindingAdmitsGroup(binding, group) ? 'routeable' : 'unsupported_by_gateway';
      })(),
    })));
    // A router's foreign candidates are another engine's Groups, bound by the same table.
    const groupsById = new Map([...inventory, ...modelGroups.flatMap((modelGroup) => modelGroup.foreignCandidates ?? [])].map((group) => [group.groupId, group]));
    this.admittedModelGroups = Object.freeze(modelGroups.map((modelGroup) => {
      const unboundCandidateGroupIds = Object.freeze(modelGroup.candidateGroupIds.filter((groupId) => {
        const candidate = groupsById.get(groupId);
        const binding = candidate === undefined ? undefined : table.bindingFor(candidate);
        return candidate === undefined || binding === undefined || !bindingAdmitsGroup(binding, candidate);
      }));
      return Object.freeze({
        ...modelGroup,
        gatewayStatus: !modelGroup.enabled ? 'disabled' : unboundCandidateGroupIds.length === 0 ? 'routeable' : 'unsupported_by_gateway',
        unboundCandidateGroupIds,
      });
    }));
    Object.freeze(this);
  }

  unavailableRouter(address: Parameters<CompiledEngine['unavailableRouter']>[0]): string | undefined {
    return this.#engine.unavailableRouter(address);
  }

  inventory(scope?: CompiledDiscoveryContext): readonly GatewayGroupInventory[] {
    const current = new Map(this.#engine.all(scope).map((group) => [group.groupId, group]));
    return Object.freeze(this.admittedGroups.map((group) => {
      const fresh = current.get(group.groupId);
      return Object.freeze({
        ...group,
        deploymentIds: fresh?.deploymentIds ?? group.deploymentIds,
        ...(fresh?.clientProfile === undefined ? {} : { clientProfile: fresh.clientProfile }),
        available: fresh?.available ?? false,
        readyProviderIds: fresh?.readyProviderIds ?? [],
        nativeBatch: fresh?.nativeBatch ?? [],
      });
    }));
  }

  modelGroupInventory(scope?: CompiledDiscoveryContext): readonly GatewayModelGroupInventory[] {
    const current = new Map(this.#engine.modelGroups(scope).map((row) => [`${row.modelGroupId}\0${row.clientDialectId}`, row]));
    return Object.freeze(this.admittedModelGroups.map((row) => {
      const fresh = current.get(`${row.modelGroupId}\0${row.clientDialectId}`);
      return Object.freeze({
        ...row,
        ...(fresh?.clientProfile === undefined ? {} : { clientProfile: fresh.clientProfile }),
        available: fresh?.available ?? false,
        readyProviderIds: fresh?.readyProviderIds ?? [],
        nativeBatch: fresh?.nativeBatch ?? [],
        readiness: fresh?.readiness ?? { candidates: [] },
        ...(fresh?.unavailableReason === undefined ? {} : { unavailableReason: fresh.unavailableReason }),
      });
    }));
  }

  /** The admitted DeploymentGroup row a ModelGroup candidate or serving receipt names. */
  group(groupId: string): GatewayGroupInventory | undefined {
    return this.inventory().find((group) => group.groupId === groupId);
  }

  /**
   * That row's admitted facts without current availability. Unlike `group`,
   * it probes no deployment's credentials, so a call reads it without probing
   * a provider its caller excludes.
   */
  admittedGroup(groupId: string): GatewayGroupRoute | undefined {
    return this.admittedGroups.find((group) => group.groupId === groupId);
  }

  bindingFor(group: CompiledGroupRoute): DialectBinding | undefined {
    return this.#table.bindingFor(group);
  }

  /** The frozen, explicit HTTP installation plan; no code import implies a route. */
  bindings(): readonly DialectBinding[] { return this.#table.bindings(); }

  matchRoute(method: string, url: URL): DialectRouteMatch | undefined {
    const selected = this.#table.select(method, url);
    if (selected?.template === undefined) return selected;
    const { binding, template: { route, publicModelId } } = selected;
    const counting = selected.countTokens === true ? { countTokens: true as const } : {};
    const requestContractId = this.requestContractFor(binding, publicModelId, route);
    if (typeof requestContractId !== 'string') {
      return Object.freeze({ binding, unresolvedModel: Object.freeze({ publicModelId, reason: requestContractId.unresolved }), ...counting });
    }
    return Object.freeze({
      binding,
      ingress: Object.freeze({
        publicModelId,
        stream: route.stream,
        semanticOperationId: route.semanticOperationId,
        nativeOperationId: route.nativeOperationId,
        requestContractId,
      }),
      ...counting,
    });
  }

  /**
   * The template routes, count routes included, that serve `publicModelId` on
   * a dialect: those whose URL resolves to one routeable Group, in installed
   * order. Discovery reads a model's served methods from here, so it never
   * lists one the plan would refuse. A ModelGroup's address is served by none,
   * as `routeTarget` refuses it and any Group it shadows on a URL-model route.
   */
  servedTemplateRoutes(clientDialectId: string, publicModelId: string): readonly DialectTemplateRoute[] {
    if (this.admittedModelGroups.some((row) => row.clientDialectId === clientDialectId && row.publicModelId === publicModelId && !operatorRoute(row))) return [];
    return this.#table.templates().filter(({ binding, route }) => binding.clientDialectId === clientDialectId
      && decodeTemplateModel(route, `${route.prefix}${encodeURIComponent(publicModelId)}${route.suffix}`) === publicModelId
      && typeof this.requestContractFor(binding, publicModelId, route) === 'string');
  }

  private requestContractFor(
    binding: DialectBinding,
    publicModelId: string,
    route: TemplateRoute,
  ): string | { readonly unresolved: 'not_served' | 'ambiguous' } {
    const aggregate = this.admittedModelGroups.find((row) => row.clientDialectId === binding.clientDialectId
      && row.publicModelId === publicModelId && operatorRoute(row) && row.gatewayStatus === 'routeable');
    const matches = this.admittedGroups.filter((group) =>
      group.gatewayStatus === 'routeable'
      && (aggregate === undefined ? group.addressable : aggregate.candidateGroupIds.includes(group.groupId))
      && group.publicModelId === publicModelId
      && group.semanticOperationId === route.semanticOperationId
      && group.nativeOperationId === route.nativeOperationId
      && group.clientDialectId === binding.clientDialectId
      && group.projectionContractId === binding.projectionContractId
      && group.projectionContractVersion === binding.projectionContractVersion
      && group.trustedProjectionImplementationId === binding.trustedProjectionImplementationId
      && group.trustedProjectionImplementationVersion === binding.trustedProjectionImplementationVersion,
    );
    if (aggregate !== undefined && matches.length !== aggregate.candidateGroupIds.length) return { unresolved: 'not_served' };
    if (matches.length === 0) return { unresolved: 'not_served' };
    if (matches.length > 1 && (aggregate === undefined || matches.some((match) => match.requestContractId !== matches[0]!.requestContractId))) return { unresolved: 'ambiguous' };
    return matches[0]!.requestContractId;
  }

  discovery(scope?: CompiledDiscoveryContext): readonly GatewayGroupInventory[] {
    return this.inventory(scope).filter((group) => group.gatewayStatus === 'routeable' && group.listed && group.available);
  }

  modelGroupDiscovery(scope?: CompiledDiscoveryContext): readonly GatewayModelGroupInventory[] {
    return this.modelGroupInventory(scope).filter((row) => row.gatewayStatus === 'routeable' && row.listed && row.available);
  }
}
