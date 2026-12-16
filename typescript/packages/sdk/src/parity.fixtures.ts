// The TypeScript reading of the language-neutral parity corpus in
// `conformance/parity`: its files, the normaliser in `normalize.v1.json`, the
// upstream replay every driver serves a case's exchanges with, and the golden
// shape. The gateway reference driver writes the goldens through it and the
// TypeScript SDK driver checks against them; Python and Rust implement the same
// contract (README.md there) and pass the same normalisation vectors.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Ajv2020 } from 'ajv/dist/2020.js';

export const REPOSITORY_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
export const CORPUS_ROOT = join(REPOSITORY_ROOT, 'conformance/parity');

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export type Language = 'typescript' | 'python' | 'rust';
export type Mode = 'embedded' | 'gateway-client';

/** One recorded upstream provider answer, served in order. */
export interface UpstreamExchange {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  /** A JSON body (`application/json`). */
  readonly json?: Json;
  /** A text body, `text/event-stream` unless `headers` says otherwise. */
  readonly text?: string;
  /** A binary body. */
  readonly base64?: string;
  /** Wait before answering; a cancelled request rejects at once. */
  readonly delayMs?: number;
  /** Block the serving thread before answering (deadline cases). */
  readonly wallDelayMs?: number;
  /** The body errors after this many bytes. */
  readonly disconnectAtByte?: number;
  /** The body pauses `stallMs` after this many bytes. */
  readonly stallAtByte?: number;
  readonly stallMs?: number;
}

/** One call of a case: an operation of `operations.v1.json` with its native wire request. */
export interface ParityStep {
  readonly operation: string;
  /** The native request body. A Gemini step's `model` moves to the URL path. */
  readonly body?: JsonObject;
  /** Native request headers: curl sends them and the SDKs pass them as call headers. */
  readonly headers?: Record<string, string>;
  /** The SDK call's fidelity option; curl states a policy only through a case's `x-tokedex-fidelity-policy` header. */
  readonly fidelity?: 'strict' | 'best_effort';
  /** The SDK call's providers option; curl states a pin only through a case's `x-tokedex-provider` header. */
  readonly providers?: readonly string[];
  /** The SDK call's providerOrder option; curl states an order only through a case's `x-tokedex-provider-order` header. */
  readonly providerOrder?: readonly string[];
  /**
   * Headers curl sends that the SDKs derive from the case's Router options
   * instead (a Router's per-model provider order): the SDKs never send them as
   * call headers.
   */
  readonly curlHeaders?: Record<string, string>;
  /** The concrete path of a gateway-only route whose pattern has a wildcard. */
  readonly path?: string;
}

export interface ParityExpectation {
  readonly accepted: boolean;
  /** Upstream requests the reference makes. */
  readonly dispatches: number;
  /** The gateway's HTTP status for a refusal before any byte of the answer. */
  readonly status?: number;
  /** A refusal names this canonical path: an issue's `path` (embedded) or the message (gateway). */
  readonly issuePath?: string;
  /** A refusal's message contains this. */
  readonly messageIncludes?: string;
  /** A refusal after the HTTP answer started: the in-stream error code. */
  readonly streamErrorCode?: string;
  /** The embedded SDK's issue path for that in-stream refusal. */
  readonly streamIssuePath?: string;
  /** An embedded refusal is the provider's error with this subkind. */
  readonly providerSubkind?: string;
  /** Fields the first upstream request body carries unchanged (checked on the reference). */
  readonly upstreamBody?: Json;
}

export interface ParityCase {
  readonly schemaVersion: 'parity-case.v1';
  readonly id: string;
  /** The test and case this came from, for history. */
  readonly source: string;
  /** The name of the sealed authority in `authorities.v1.json` both the gateway and the SDKs serve. */
  readonly authority: string;
  /**
   * Where the golden comes from: curl against the gateway, unless the case is
   * SDK behaviour with no gateway counterpart, whose golden the TypeScript SDK
   * writes. Such a case runs embedded only.
   */
  readonly reference?: 'typescript';
  /** Provider credentials by resolver reference. */
  readonly credentials: Record<string, string>;
  /** Embedded Router options. */
  readonly router?: {
    readonly ownerKey?: string;
    readonly batch?: { readonly receiptSecret?: string; readonly xiaomiBatchOrigin?: string };
    /** Native endpoints declared to the Router beside its authority (`RouterOptions.customModels`). */
    readonly customModels?: readonly Json[];
    /** The Router's provider order by model id (`RouterOptions.providerOrder`), in both modes. */
    readonly providerOrder?: Readonly<Record<string, readonly string[]>>;
  };
  readonly steps: readonly ParityStep[];
  readonly upstream: readonly UpstreamExchange[];
  readonly expect: ParityExpectation;
  /** The Responses clock fields the host mints for these exchanges. */
  readonly generatedClocks: readonly string[];
  /** Identity-shaped strings the case configures rather than the host mints (public model ids), kept exactly. */
  readonly supplied?: readonly string[];
  /** Values no SDK observation may retain. */
  readonly sensitiveValues?: readonly string[];
  /** The reference's gateway composition when it is not the case's authority alone: `user-management` serves inference keys with budgets and rate limits. */
  readonly gateway?: 'user-management';
  /** How the SDK drivers run it; the gateway reference always runs it with curl. */
  readonly modes: readonly Mode[];
  /** A language that does not run this case (or these modes of it), with the ledger row that records why. */
  readonly skip?: Partial<Record<Language, { readonly ledger: string; readonly reason: string; readonly modes?: readonly Mode[] }>>;
}

export interface SseRecord {
  readonly event?: string;
  /** Parsed JSON, or the raw data line(s) when they are not JSON (`[DONE]`). */
  readonly data: Json;
}

export interface GatewayRequestRecord {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: Json;
}

export interface GatewayResponseRecord {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body?: Json;
  readonly events?: readonly SseRecord[];
  readonly text?: string;
}

export interface UpstreamRequestRecord {
  readonly method: string;
  readonly url: string;
  readonly body: Json;
  readonly headers: Record<string, string>;
  readonly headerNames: readonly string[];
}

export type GoldenOutcome =
  | { readonly accepted: true; readonly result: Json }
  | { readonly accepted: false; readonly status: number; readonly error: Json };

export interface ParityGolden {
  readonly schemaVersion: 'parity-golden.v1';
  readonly case: string;
  /** sha256 of the case file this golden was written from. */
  readonly caseDigest: string;
  /** What curl sent and the gateway answered, per step, normalised and stable. */
  readonly exchanges: readonly { readonly request: GatewayRequestRecord; readonly response: GatewayResponseRecord }[];
  readonly upstream: readonly UpstreamRequestRecord[];
  readonly outcome: GoldenOutcome;
}

export interface Operation {
  readonly id: string;
  readonly route: { readonly method: 'GET' | 'POST' | 'DELETE' | 'PATCH' | 'PUT'; readonly path: string; readonly query?: string; readonly body?: JsonObject };
  readonly streaming: boolean;
  /** The native-wire.v1.json definition an accepted result (each event, when streamed) validates against. */
  readonly wire?: string;
  readonly embedded?: 'not-served';
  /** The gateway serves this route only in this composition. */
  readonly requires?: 'user-management';
  readonly result?: 'data' | 'batch-results';
  /** Embedded refusals carry the gateway's HTTP status, code and message. */
  readonly embeddedErrors?: 'http';
  readonly parsed?: true;
  /** Each SDK's method; absent on a gateway-only route. */
  readonly sdk?: Record<Language, string>;
  /** Why a gateway-only route has no SDK method. */
  readonly reason?: string;
}

export interface NormalizeRules {
  readonly identities: {
    readonly keys: readonly string[];
    readonly placeholder: string;
    readonly routerReasoning: { readonly key: string; readonly whenType: string; readonly pattern: string; readonly prefix: string };
  };
  readonly clocks: { readonly placeholder: string; readonly stableValue: number };
  readonly upstreamRequest: { readonly headerValues: readonly string[]; readonly headerNamesDropped: readonly string[] };
  readonly gatewayResponse: { readonly headerValues: readonly string[] };
  readonly gatewayRequest: { readonly headerValues: readonly string[]; readonly credentialHeaders: readonly string[]; readonly credentialPlaceholder: string };
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

const operationsFile = readJson<{ operations: Operation[]; gatewayOnly: Operation[] }>(join(CORPUS_ROOT, 'operations.v1.json'));
/** The operations every SDK exposes. */
export const operations: readonly Operation[] = operationsFile.operations;
/** The gateway's other routes, which only curl-only cases exercise. */
export const gatewayOnly: readonly Operation[] = operationsFile.gatewayOnly;
export const normalizeRules: NormalizeRules = readJson(join(CORPUS_ROOT, 'normalize.v1.json'));

export function operation(id: string): Operation {
  const found = operations.find((row) => row.id === id) ?? gatewayOnly.find((row) => row.id === id);
  if (found === undefined) throw new Error(`parity operation ${id} is not in operations.v1.json`);
  return found;
}

/**
 * Every corpus file's form: two-space indented, newline-terminated, object keys
 * in the order they were written. Key order is kept because a recorded provider
 * answer is replayed byte for byte, and the engines read some provider blocks
 * in their wire order.
 */
export function canonicalJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export const codePointOrder = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

export const sha256 = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

// ── Authorities ──────────────────────────────────────────────────────────────

/**
 * `authorities.v1.json`: every sealed authority the cases serve, in one file.
 * A compiled Group embeds its projection contract and operation, so most of an
 * authority repeats; a subtree of at least `SHARED_MIN_LENGTH` JSON characters
 * that occurs more than once across the authorities is stored once in `shared`,
 * under the first 16 hex digits of its sha256, and replaced by
 * `{ "$shared": "<key>" }`. Expanding an authority restores it exactly, which
 * its seal proves when an SDK or the gateway loads it.
 */
export interface AuthorityFile {
  readonly schemaVersion: 'parity-authorities.v1';
  readonly shared: Record<string, Json>;
  readonly authorities: Record<string, Json>;
}

const SHARED_MIN_LENGTH = 256;

/** The `authorities.v1.json` text for these authorities: one line per shared subtree and per authority. */
export function packAuthorities(authorities: ReadonlyMap<string, unknown>): string {
  const counts = new Map<string, number>();
  const count = (node: unknown, root: boolean): void => {
    if (node === null || typeof node !== 'object') return;
    if (!Array.isArray(node) && '$shared' in node) throw new Error('an authority already holds a $shared member');
    const text = JSON.stringify(node);
    if (!root && text.length >= SHARED_MIN_LENGTH) counts.set(text, (counts.get(text) ?? 0) + 1);
    for (const child of Object.values(node)) count(child, false);
  };
  for (const authority of authorities.values()) count(authority, true);
  const shared = new Map<string, Json>();
  const keys = new Map<string, string>();
  const pack = (node: Json, root: boolean): Json => {
    if (node === null || typeof node !== 'object') return node;
    const children = (): Json => (Array.isArray(node) ? node.map((child) => pack(child, false)) : Object.fromEntries(Object.entries(node).map(([key, child]) => [key, pack(child, false)])));
    const text = JSON.stringify(node);
    if (root || (counts.get(text) ?? 0) < 2) return children();
    let key = keys.get(text);
    if (key === undefined) {
      key = sha256(text).slice(0, 16);
      if (shared.has(key)) throw new Error(`two shared authority subtrees have the key ${key}`);
      keys.set(text, key);
      shared.set(key, children());
    }
    return { $shared: key };
  };
  const packed = [...authorities].sort(([left], [right]) => codePointOrder(left, right)).map(([name, authority]) => [name, pack(authority as Json, true)] as const);
  // A subtree that only ever occurs inside one shared subtree is referenced once: put it back.
  const references = new Map<string, number>();
  const tally = (node: Json): void => {
    if (node === null || typeof node !== 'object') return;
    if (!Array.isArray(node) && typeof node.$shared === 'string') references.set(node.$shared, (references.get(node.$shared) ?? 0) + 1);
    for (const child of Object.values(node)) tally(child);
  };
  for (const [, authority] of packed) tally(authority);
  for (const body of shared.values()) tally(body);
  const inline = (node: Json): Json => {
    if (node === null || typeof node !== 'object') return node;
    if (!Array.isArray(node) && typeof node.$shared === 'string' && references.get(node.$shared) === 1) return inline(shared.get(node.$shared)!);
    return Array.isArray(node) ? node.map(inline) : Object.fromEntries(Object.entries(node).map(([key, child]) => [key, inline(child)]));
  };
  const entries = (rows: readonly (readonly [string, Json])[]): string => rows.map(([key, value]) => `    ${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(',\n');
  const kept = [...shared].filter(([key]) => references.get(key)! > 1).sort(([left], [right]) => codePointOrder(left, right)).map(([key, body]) => [key, inline(body)] as const);
  const text = `{\n  "schemaVersion": "parity-authorities.v1",\n  "shared": {\n${entries(kept)}\n  },\n  "authorities": {\n${entries(packed.map(([name, authority]) => [name, inline(authority)]))}\n  }\n}\n`;
  const file = JSON.parse(text) as AuthorityFile;
  for (const [name, authority] of authorities) {
    if (JSON.stringify(expandShared(file.authorities[name]!, file.shared)) !== JSON.stringify(authority)) throw new Error(`authority ${name} does not expand to itself`);
  }
  return text;
}

/** An authority from `authorities.v1.json` with its shared subtrees put back. */
export function expandShared(node: Json, shared: Readonly<Record<string, Json>>): Json {
  if (node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((child) => expandShared(child, shared));
  if (typeof node.$shared === 'string' && Object.keys(node).length === 1) {
    const body = shared[node.$shared];
    if (body === undefined) throw new Error(`authorities.v1.json has no shared subtree ${node.$shared}`);
    return expandShared(body, shared);
  }
  return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, expandShared(child, shared)]));
}

// ── Native wire types ────────────────────────────────────────────────────────

const wireSchema = readJson<{ $id: string }>(join(REPOSITORY_ROOT, 'conformance/native-wire.v1.json'));
let wire: InstanceType<typeof Ajv2020> | undefined;

/** An accepted result must be the operation's public wire type: one value, or every event of a stream. */
export function checkWire(operationId: string, result: unknown): void {
  const op = operation(operationId);
  if (op.wire === undefined) return;
  if (wire === undefined) {
    wire = new Ajv2020({ strict: false, allErrors: true });
    wire.addSchema(wireSchema);
  }
  const validate = wire.getSchema(`${wireSchema.$id}#/$defs/${op.wire}`);
  if (validate === undefined) throw new Error(`native-wire.v1.json has no definition ${op.wire}`);
  const value = op.parsed === true ? (result as { response?: unknown } | null)?.response : result;
  for (const payload of op.streaming ? value as unknown[] : [value]) {
    if (!validate(payload)) throw new Error(`${operationId} violates the public wire type ${op.wire}: ${wire.errorsText(validate.errors)}`);
  }
}

// ── Driver files ─────────────────────────────────────────────────────────────

/**
 * The operations whose cases have a test file of their own in the gateway
 * reference and in the TypeScript driver, so that Vitest runs each driver on
 * every core. They are the operations most cases start with.
 */
export const OWN_FILE_OPERATIONS = [
  'responses.create', 'responses.stream', 'chat.completions.create', 'chat.completions.stream', 'messages.create', 'messages.stream',
] as const;
/** The file of every case that starts with any other operation. */
export const OTHER_OPERATIONS = 'other-operations';
export type DriverFile = (typeof OWN_FILE_OPERATIONS)[number] | typeof OTHER_OPERATIONS;
export const DRIVER_FILES: readonly DriverFile[] = [...OWN_FILE_OPERATIONS, OTHER_OPERATIONS];

/** The driver file a case runs in: that of its first step's operation. */
export function driverFile(kase: Pick<ParityCase, 'steps'>): DriverFile {
  const first = kase.steps[0]!.operation;
  return OWN_FILE_OPERATIONS.find((operationId) => operationId === first) ?? OTHER_OPERATIONS;
}

/** A driver file's test file in a driver whose test files start with `prefix`: `responses.create` is `<prefix>responses-create.test.ts`. */
const driverTestFileName = (prefix: string, file: DriverFile): string => `${prefix}${file.replaceAll('.', '-')}.test.ts`;

/** The names of a driver's test files, one for each driver file. */
export const driverTestFileNames = (prefix: string): string[] => DRIVER_FILES.map((file) => driverTestFileName(prefix, file));

/**
 * The driver file a test file runs, which only the test file's own name says.
 * A test file that named its driver file itself could name another's, run that
 * one's cases twice and leave its own unrun.
 */
export function driverFileOfTestFile(testFileUrl: string, prefix: string): DriverFile {
  const name = basename(fileURLToPath(testFileUrl));
  const file = DRIVER_FILES.find((candidate) => driverTestFileName(prefix, candidate) === name);
  if (file === undefined) throw new Error(`${name} runs no driver file: a driver's test files are ${driverTestFileNames(prefix).join(', ')}`);
  return file;
}

// ── Corpus files ─────────────────────────────────────────────────────────────

export const casePath = (id: string): string => join(CORPUS_ROOT, 'cases', `${id}.json`);
export const goldenPath = (id: string): string => join(CORPUS_ROOT, 'goldens', `${id}.json`);
export const AUTHORITIES_PATH = join(CORPUS_ROOT, 'authorities.v1.json');
export const MANIFEST_PATH = join(CORPUS_ROOT, 'manifest.v1.json');

/** Every `.json` under a corpus directory, as ids relative to it. */
export function corpusIds(directory: 'cases' | 'goldens'): string[] {
  const root = join(CORPUS_ROOT, directory);
  if (!existsSync(root)) return [];
  const ids: string[] = [];
  const walk = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.name.endsWith('.json')) ids.push(relative(root, child).slice(0, -'.json'.length).split('\\').join('/'));
    }
  };
  walk(root);
  return ids.sort(codePointOrder);
}

export interface Manifest {
  readonly schemaVersion: 'parity-manifest.v1';
  /** sha256 of the installed catalogue files the cases and authorities were derived from. */
  readonly catalogue: Record<string, string>;
  /** sha256 of operations.v1.json and normalize.v1.json. */
  readonly contract: Record<string, string>;
  /** sha256 of each case file. */
  readonly cases: Record<string, string>;
  /** sha256 of `authorities.v1.json`. */
  readonly authorities: string;
}

/** The installed catalogue files every SDK and the gateway serve. A change to them makes the corpus stale. */
export const CATALOGUE_FILES = [
  'typescript/catalogue/production/expected/compiled.v1.json',
  'typescript/catalogue/sdk-runtime/runtime.v1.json',
] as const;

export const CONTRACT_FILES = ['conformance/parity/operations.v1.json', 'conformance/parity/normalize.v1.json', 'conformance/parity/normalize/vectors.v1.json'] as const;

export const fileDigest = (repositoryPath: string): string => sha256(readFileSync(join(REPOSITORY_ROOT, repositoryPath)));

export function loadCase(id: string): { readonly kase: ParityCase; readonly digest: string } {
  const bytes = readFileSync(casePath(id), 'utf8');
  return { kase: JSON.parse(bytes) as ParityCase, digest: sha256(bytes) };
}

export const loadGolden = (id: string): ParityGolden => readJson(goldenPath(id));

let authorityFile: AuthorityFile | undefined;
const authorities = new Map<string, unknown>();
export function loadAuthority(name: string): unknown {
  if (!authorities.has(name)) {
    authorityFile ??= readJson<AuthorityFile>(AUTHORITIES_PATH);
    const packed = authorityFile.authorities[name];
    if (packed === undefined) throw new Error(`authorities.v1.json has no authority ${name}`);
    authorities.set(name, expandShared(packed, authorityFile.shared));
  }
  return structuredClone(authorities.get(name));
}

/**
 * Refuse a corpus whose cases, authorities or contract changed, or whose
 * catalogue moved, since the gateway reference last wrote the goldens.
 */
export function checkManifest(): Manifest {
  const manifest = readJson<Manifest>(MANIFEST_PATH);
  const stale: string[] = [];
  for (const [path, digest] of Object.entries(manifest.catalogue)) if (fileDigest(path) !== digest) stale.push(path);
  for (const [path, digest] of Object.entries(manifest.contract)) if (fileDigest(path) !== digest) stale.push(path);
  const listed = Object.keys(manifest.cases).sort(codePointOrder);
  const present = corpusIds('cases');
  if (listed.join('\n') !== present.join('\n')) stale.push('the set of case files');
  for (const id of present) if (manifest.cases[id] !== undefined && sha256(readFileSync(casePath(id))) !== manifest.cases[id]) stale.push(`cases/${id}.json`);
  if (sha256(readFileSync(AUTHORITIES_PATH)) !== manifest.authorities) stale.push('authorities.v1.json');
  if (stale.length > 0) {
    throw new Error(`The parity corpus is stale (${stale.join(', ')}). Regenerate it (catalogue:generate does this too): pnpm -C typescript exec vitest run --update --project parity:gateway`);
  }
  return manifest;
}

// ── Normalisation ────────────────────────────────────────────────────────────

/** Strings an upstream exchange supplies; a host does not mint these, so they are compared exactly. */
export function suppliedStrings(exchanges: readonly UpstreamExchange[]): Set<string> {
  const supplied = new Set<string>();
  const collect = (node: unknown): void => {
    if (typeof node === 'string') supplied.add(node);
    else if (Array.isArray(node)) node.forEach(collect);
    else if (node !== null && typeof node === 'object') Object.values(node).forEach(collect);
  };
  for (const exchange of exchanges) {
    collect(exchange.json);
    for (const line of (exchange.text ?? '').split('\n')) {
      if (!line.startsWith('data:')) continue;
      try { collect(JSON.parse(line.slice(5))); } catch { /* A terminal marker carries no identity. */ }
    }
  }
  return supplied;
}

export interface NormalizeContext {
  readonly supplied: ReadonlySet<string>;
  readonly generatedClocks: readonly string[];
}

export const normalizeContext = (kase: Pick<ParityCase, 'upstream' | 'generatedClocks' | 'supplied'>): NormalizeContext =>
  ({ supplied: new Set([...suppliedStrings(kase.upstream), ...kase.supplied ?? []]), generatedClocks: kase.generatedClocks });

const isClock = (node: Record<string, unknown>, key: string, context: NormalizeContext): boolean =>
  (node.object === 'response' && context.generatedClocks.includes(key))
  || (typeof node.object === 'string' && node.object.startsWith('chat.completion') && key === 'created');

const isIdentity = (key: string, child: unknown, context: NormalizeContext): child is string =>
  normalizeRules.identities.keys.includes(key) && typeof child === 'string' && !context.supplied.has(child);

const routerReasoning = (node: Record<string, unknown>, key: string, child: string): boolean => {
  const rule = normalizeRules.identities.routerReasoning;
  return key === rule.key && node.type === rule.whenType && new RegExp(rule.pattern, 'u').test(child);
};

/**
 * Replace host-minted identities by `$identity-<n>` in order of first
 * appearance (object keys in code-point order) and host clocks by `$clock`.
 */
export function normalizeResult(value: unknown, context: NormalizeContext): Json {
  const identities = new Map<string, string>();
  const placeholder = (identity: string): string => {
    if (identity === '') throw new Error('a host-minted identity must be nonempty');
    if (!identities.has(identity)) identities.set(identity, normalizeRules.identities.placeholder.replace('{n}', String(identities.size)));
    return identities.get(identity)!;
  };
  const visit = (node: unknown): Json => {
    if (Array.isArray(node)) return node.map(visit);
    if (node === null || typeof node !== 'object') return node as Json;
    const record = node as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort(codePointOrder).filter((key) => record[key] !== undefined).map((key): [string, Json] => {
      const child = record[key];
      if (isIdentity(key, child, context)) {
        const replaced = placeholder(child);
        return [key, routerReasoning(record, key, child) ? `${normalizeRules.identities.routerReasoning.prefix}${replaced}` : replaced];
      }
      if (isClock(record, key, context)) {
        if (typeof child !== 'number') throw new Error(`clock ${key} must be a number`);
        return [key, normalizeRules.clocks.placeholder];
      }
      return [key, visit(child)];
    }));
  };
  return visit(value);
}

/**
 * The same identities and clocks replaced by stable values that still parse
 * as the wire types: an identity becomes `$identity-<n>` (a router reasoning
 * id keeps its pattern), a clock becomes `clocks.stableValue`. Strings equal to
 * a replaced identity anywhere else (a later request's `previous_response_id`)
 * change with it.
 */
export function stabilizer(context: NormalizeContext): { collect(value: unknown): void; apply<T>(value: T): T; path(path: string): string } {
  const identities = new Map<string, string>();
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(collect); return; }
    if (node === null || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    for (const key of Object.keys(record).sort(codePointOrder)) {
      const child = record[key];
      if (isIdentity(key, child, context) && !identities.has(child)) {
        const index = identities.size;
        identities.set(child, routerReasoning(record, key, child) ? `rs_tokedex_${index.toString(16).padStart(32, '0')}` : normalizeRules.identities.placeholder.replace('{n}', String(index)));
      } else collect(child);
    }
  };
  const apply = (node: unknown): unknown => {
    if (typeof node === 'string') return identities.get(node) ?? node;
    if (Array.isArray(node)) return node.map(apply);
    if (node === null || typeof node !== 'object') return node;
    const record = node as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).filter((key) => record[key] !== undefined).map((key) => [key,
      isClock(record, key, context) && typeof record[key] === 'number' ? normalizeRules.clocks.stableValue : apply(record[key])]));
  };
  /** A request path naming a replaced identity (a Batch job) names its stable value, encoded as a client encodes it. */
  const path = (value: string): string => [...identities].reduce((current, [identity, stable]) =>
    current.split(encodeURIComponent(identity)).join(encodeURIComponent(stable)), value);
  return { collect, apply: <T>(value: T) => apply(value) as T, path };
}

/** An upstream request as recorded by a replay transport, before normalisation. */
export interface RecordedUpstreamRequest {
  readonly method: string;
  readonly url: string;
  readonly body: Json;
  readonly headers: Headers | Record<string, string>;
}

/** A multipart body as `{ "$multipart": [{ name, filename?, contentType?, text }] }`, in part order. */
export function multipartBody(contentType: string, text: string): Json {
  const boundary = /boundary="?([^";]+)"?/u.exec(contentType)?.[1];
  if (boundary === undefined) throw new Error('a multipart body names no boundary');
  const parts: Json[] = [];
  for (const chunk of text.split(`--${boundary}`).slice(1)) {
    if (chunk.startsWith('--')) break;
    const separator = chunk.indexOf('\r\n\r\n');
    const head = chunk.slice(0, separator).trim().split('\r\n');
    const body = chunk.slice(separator + 4).replace(/\r\n$/u, '');
    const header = (name: string) => head.find((line) => line.toLowerCase().startsWith(`${name}:`))?.slice(name.length + 1).trim();
    const disposition = header('content-disposition') ?? '';
    const filename = /filename="([^"]*)"/u.exec(disposition)?.[1];
    const type = header('content-type');
    parts.push({ name: /\bname="([^"]*)"/u.exec(disposition)?.[1] ?? '', ...(filename === undefined ? {} : { filename }), ...(type === undefined ? {} : { contentType: type }), text: body });
  }
  return { $multipart: parts };
}

/** HTTP client defaults are not provider authentication or dialect controls; a multipart boundary is random. */
export function normalizeUpstreamRequest(request: RecordedUpstreamRequest): UpstreamRequestRecord {
  const headers = request.headers instanceof Headers ? Object.fromEntries(request.headers) : Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value]));
  if (headers['content-type']?.toLowerCase().startsWith('multipart/form-data')) headers['content-type'] = 'multipart/form-data; boundary=$boundary';
  const rules = normalizeRules.upstreamRequest;
  return {
    method: request.method,
    url: request.url,
    body: request.body,
    headers: Object.fromEntries(rules.headerValues.filter((name) => headers[name] !== undefined).map((name) => [name, headers[name]!])),
    headerNames: Object.keys(headers).filter((name) => !rules.headerNamesDropped.includes(name)).sort(codePointOrder),
  };
}

// ── Upstream replay ──────────────────────────────────────────────────────────

const abortableDelay = (ms: number, signal: AbortSignal | null | undefined): Promise<void> => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason); return; }
  const onAbort = (): void => { clearTimeout(timer); reject(signal!.reason); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

/** A Response for one recorded exchange; a text body arrives seven bytes at a time to cross UTF-8 and SSE boundaries. */
export async function replayResponse(exchange: UpstreamExchange, signal?: AbortSignal | null): Promise<Response> {
  if (exchange.wallDelayMs !== undefined) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, exchange.wallDelayMs);
  if (exchange.delayMs !== undefined) await abortableDelay(exchange.delayMs, signal);
  const headers = new Headers(exchange.headers);
  if (exchange.base64 !== undefined) return new Response(Buffer.from(exchange.base64, 'base64'), { status: exchange.status ?? 200, headers });
  if (exchange.json !== undefined) {
    headers.set('content-type', 'application/json');
    return new Response(JSON.stringify(exchange.json), { status: exchange.status ?? 200, headers });
  }
  if (!headers.has('content-type')) headers.set('content-type', 'text/event-stream');
  const bytes = new TextEncoder().encode(exchange.text ?? '');
  const boundary = exchange.disconnectAtByte ?? exchange.stallAtByte;
  let offset = 0;
  let stalled = boundary === undefined;
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!stalled && offset >= boundary!) {
        if (exchange.disconnectAtByte !== undefined) throw new Error('fixture body disconnected');
        stalled = true;
        await abortableDelay(exchange.stallMs ?? 0, signal);
      }
      if (offset >= bytes.length) { controller.close(); return; }
      const end = Math.min(offset + 7, stalled ? bytes.length : boundary!, bytes.length);
      controller.enqueue(bytes.slice(offset, end));
      offset = end;
    },
  }), { status: exchange.status ?? 200, headers });
}

/** A `fetch` that serves a case's exchanges in order, records each request, and refuses anything more. */
export function replayFetch(exchanges: readonly UpstreamExchange[], requests: RecordedUpstreamRequest[]): typeof fetch {
  let next = 0;
  return async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const mediaType = request.headers.get('content-type')?.split(';', 1)[0]!.trim().toLowerCase();
    const contentType = request.headers.get('content-type') ?? '';
    const body = request.body === null ? null
      : mediaType === 'application/json' ? await request.clone().json() as Json
        : mediaType === 'multipart/form-data' ? multipartBody(contentType, await request.clone().text()) : null;
    requests.push({ method: request.method, url: request.url, body, headers: new Headers(request.headers) });
    const exchange = exchanges[next++];
    if (exchange === undefined) throw new Error('the parity replay refuses an unrecorded upstream request');
    return replayResponse(exchange, request.signal);
  };
}

// ── SSE ──────────────────────────────────────────────────────────────────────

/** Server-sent events: `event` and `data` fields, records split on blank lines, comments dropped. */
export function parseSseText(text: string): SseRecord[] {
  const records: SseRecord[] = [];
  for (const block of text.replace(/\r\n?/gu, '\n').split('\n\n')) {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line === '' || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /u, '');
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
    if (data.length === 0 && event === undefined) continue;
    const raw = data.join('\n');
    let parsed: Json;
    try { parsed = JSON.parse(raw) as Json; } catch { parsed = raw; }
    records.push(event === undefined ? { data: parsed } : { event, data: parsed });
  }
  return records;
}

export const serializeSse = (records: readonly SseRecord[]): string =>
  records.map((record) => `${record.event === undefined ? '' : `event: ${record.event}\n`}data: ${typeof record.data === 'string' ? record.data : JSON.stringify(record.data)}\n\n`).join('');

/** A buffered or streamed gateway answer as a native result: SSE payloads in order, `[DONE]` dropped. */
export function streamPayloads(records: readonly SseRecord[]): Json[] {
  return records.filter((record) => record.data !== '[DONE]').map((record) => record.data);
}

/** The in-stream error an SSE answer carries, as the gateway reference reads one. */
export function streamError(record: SseRecord): Json | undefined {
  const packet = record.data;
  if (packet === null || typeof packet !== 'object' || Array.isArray(packet)) return undefined;
  const response = packet.response as JsonObject | undefined;
  if (record.event === 'error' || (packet.error !== undefined && packet.error !== null) || packet.type === 'error' || packet.type === 'response.failed') {
    const error = (packet.error ?? response?.error ?? packet) as JsonObject;
    // The fidelity report the gateway disclosed with the refusal travels with it.
    const report = packet['x-tokedex-fidelity-v1'];
    return report === undefined ? error : { ...error, projectionReport: report };
  }
  return undefined;
}

// ── Multi-step substitution ──────────────────────────────────────────────────

/** Every native function-call id of a buffered result or an event list, in order. */
export function nativeCallIds(operationId: string, result: unknown): string[] {
  const value = result as never;
  const ids: (string | undefined)[] = [];
  if (operationId.startsWith('chat.completions')) {
    if (operationId.endsWith('.stream')) ids.push(...(value as { choices?: { delta?: { tool_calls?: { id?: string }[] } }[] }[]).flatMap((event) => event.choices ?? []).flatMap((choice) => choice.delta?.tool_calls ?? []).map((call) => call.id));
    else ids.push(...((value as { choices?: { message?: { tool_calls?: { id: string }[] } }[] }).choices?.[0]?.message?.tool_calls ?? []).map((call) => call.id));
  } else if (operationId.startsWith('messages')) {
    if (operationId.endsWith('.stream')) ids.push(...(value as { type: string; content_block?: { type: string; id: string } }[]).filter((event) => event.type === 'content_block_start' && event.content_block?.type === 'tool_use').map((event) => event.content_block!.id));
    else ids.push(...((value as { content?: { type: string; id: string }[] }).content ?? []).filter((block) => block.type === 'tool_use').map((block) => block.id));
  }
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && id !== ''))];
}

/** The first native function-call id of a buffered result or an event list. */
export function nativeCallId(operationId: string, result: unknown): string | undefined {
  return nativeCallIds(operationId, result)[0];
}

/** The text of a Responses object's output messages. */
export function responseText(response: unknown): string {
  const output = (response as { output?: { type: string; content?: { type: string; text?: string }[] }[] } | null)?.output ?? [];
  return output.flatMap((item) => (item.type === 'message' ? (item.content ?? []).filter((part) => part.type === 'output_text').map((part) => part.text ?? '') : [])).join('');
}

/** The latest Responses id a step produced, buffered or streamed. */
export function responseId(result: unknown): string | undefined {
  if (Array.isArray(result)) return (result as { response?: { id?: string } }[]).findLast((event) => event.response?.id !== undefined)?.response?.id;
  const value = result as { id?: unknown; response?: { id?: unknown }; output_parsed?: unknown } | null;
  return (value?.output_parsed === undefined ? value?.id : value.response?.id) as string | undefined;
}

// ── Repeated text ────────────────────────────────────────────────────────────

/** `{ "$repeat": "a", "count": 3 }` stands for `"aaa"` in a case's bodies and upstream JSON. */
export interface Repeat { readonly $repeat: string; readonly count: number }

const isRepeat = (node: unknown): node is Repeat => node !== null && typeof node === 'object' && !Array.isArray(node)
  && Object.keys(node).length === 2 && typeof (node as Repeat).$repeat === 'string' && Number.isSafeInteger((node as Repeat).count);

/** Every repeat a value declares. */
export function repeatsOf(value: unknown): Repeat[] {
  const found: Repeat[] = [];
  const visit = (node: unknown): void => {
    if (isRepeat(node)) found.push(node);
    else if (Array.isArray(node)) node.forEach(visit);
    else if (node !== null && typeof node === 'object') Object.values(node).forEach(visit);
  };
  visit(value);
  return found;
}

/** The value with each repeat written out: what is sent and served. */
export function expandRepeats<T>(value: T): T {
  const visit = (node: unknown): unknown => {
    if (isRepeat(node)) return node.$repeat.repeat(node.count);
    if (Array.isArray(node)) return node.map(visit);
    if (node !== null && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, visit(child)]));
    return node;
  };
  return visit(value) as T;
}

/** The value with each written-out repeat folded back: what goldens record and drivers compare. */
export function compressRepeats<T>(value: T, repeats: readonly Repeat[]): T {
  if (repeats.length === 0) return value;
  const visit = (node: unknown): unknown => {
    if (typeof node === 'string') return repeats.find((repeat) => node.length === repeat.$repeat.length * repeat.count && node === repeat.$repeat.repeat(repeat.count)) ?? node;
    if (Array.isArray(node)) return node.map(visit);
    if (node !== null && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, visit(child)]));
    return node;
  };
  return visit(value) as T;
}

/** A case as it runs: bodies and upstream answers written out. */
export const expandCase = (kase: ParityCase): ParityCase => ({ ...kase, steps: expandRepeats(kase.steps), upstream: expandRepeats(kase.upstream) });

/**
 * Resolve `$previous` (`previous_response_id`), `$nativeCallId` (`$nativeCallId:N`, the previous step's N-th
 * native call, counting from 0) and `$batch` markers from earlier steps.
 */
export function substituteStep(body: JsonObject | undefined, previous: { readonly responseId?: string; readonly nativeCallId?: string; readonly nativeCallIds?: readonly string[]; readonly batchId?: string }): JsonObject {
  const visit = (node: Json): Json => {
    if (node === '$batch') {
      if (previous.batchId === undefined) throw new Error('$batch needs an earlier Batch job');
      return previous.batchId;
    }
    if (node === '$nativeCallId') {
      if (previous.nativeCallId === undefined) throw new Error('$nativeCallId needs an earlier native tool call');
      return previous.nativeCallId;
    }
    const indexed = typeof node === 'string' ? /^\$nativeCallId:(\d+)$/u.exec(node) : null;
    if (indexed !== null) {
      const id = previous.nativeCallIds?.[Number(indexed[1])];
      if (id === undefined) throw new Error(`${node} needs that many native tool calls in the earlier step`);
      return id;
    }
    if (Array.isArray(node)) return node.map(visit);
    if (node !== null && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, visit(child)]));
    return node;
  };
  const resolved = visit(structuredClone(body ?? {})) as JsonObject;
  if (resolved.previous_response_id === '$previous') {
    if (previous.responseId === undefined) throw new Error('$previous needs an earlier Responses result');
    resolved.previous_response_id = previous.responseId;
  }
  return resolved;
}
