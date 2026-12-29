import { itemsWithoutCacheBreakpoints } from '@tokedex/codecs/google';
import {
  CanonicalInputSchema,
  assertCredentialAffinity,
  canonicalJson,
  canonicalStringify,
  declaredToolArgumentDefaults,
  isToolArgumentDefaults,
  sameToolArguments,
  toolArgumentsKey,
  withoutEchoedArgumentDefaults,
  type CanonicalInput,
  type CustomToolCallItem,
  type CustomToolCallOutputItem,
  type FunctionCallItem,
  type FunctionCallOutputItem,
  type InputContentPart,
  type InputItem,
  type JsonValue,
  type ToolArgumentDefaults,
  type ToolDefinition,
} from '@tokedex/core/ir';
import { parseServingSelection } from '../contracts/serving-selection.js';
import type { CompiledServingReceipt, CompiledDeploymentServingReceipt } from '../contracts/receipts.js';
import {
  MAX_RESPONSE_CONTINUATION_RECORD_BYTES,
  PublicToolTurnTooLargeError,
  ResponseContinuationCorruptError,
  ResponseContinuationKeyError,
  assertResponseContinuationKey,
} from './response-store-limits.js';

/**
 * A shared, owner-bound immutable record for one public assistant tool turn.
 * It is distinct from `previous_response_id` storage: public tool IDs identify
 * this record and an ordinal, while the retained canonical history keeps native
 * IDs and provider state private until a validated replay restores them.
 *
 * Stored, both histories name each inline base64 payload by its place in one
 * `attachments` table rather than carrying it: they hold the same files and
 * images, which would otherwise count twice against the record bound.
 */
export interface PublicToolTurnRecord {
  readonly schemaVersion: 2;
  readonly kind: 'public-tool-turn';
  readonly recordId: string;
  readonly ownerKey: string;
  readonly authority: PublicToolReplayAuthority;
  readonly ancestry: readonly string[];
  readonly history: readonly InputItem[];
  readonly publicTurn: {
    /** Canonical public assistant grouping that an HTTP decoder will echo. */
    readonly assistantMessageId: string;
    /** Private native assistant grouping used to recover provider state. */
    readonly nativeAssistantMessageId: string;
    /** Exact public-visible assistant text blocks; never a lookup key. */
    readonly content: readonly { readonly type: 'output_text'; readonly text: string }[];
    /** Exact full public canonical history through this assistant turn. */
    readonly visibleHistory: readonly InputItem[];
    readonly toolCalls: readonly PublicToolReplayCall[];
  };
  /** Trusted serving receipt captured by the compiled Engine after selection. */
  readonly servingReceipt: CompiledDeploymentServingReceipt;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface PublicToolReplayAuthority {
  readonly tenantId: string;
  readonly configurationRevision: string;
  readonly configurationContentDigest: string;
  readonly groupId: string;
  readonly servingGroupId: string;
  readonly clientDialectId: string;
  readonly publicModelId: string;
  readonly semanticOperationId: string;
  readonly nativeOperationId: string;
  readonly deploymentId: string;
  readonly continuationDomainId: string;
  readonly continuationPolicyId: string;
  /** The ModelGroup a turn was addressed through; absent for a DeploymentGroup address. */
  readonly modelGroupId?: string;
}

/** A call the caller runs itself: a function's, or a custom tool's. */
export type ClientToolCall<Item = InputItem> = Extract<Item, { readonly type: 'function_call' | 'custom_tool_call' }>;

export function isClientToolCall<Item extends { readonly type: string }>(item: Item): item is ClientToolCall<Item> {
  return item.type === 'function_call' || item.type === 'custom_tool_call';
}

/** What the model wrote for the tool: a function's JSON arguments or a custom tool's free-form input. */
export function clientToolPayload(call: Pick<FunctionCallItem, 'type' | 'arguments'> | Pick<CustomToolCallItem, 'type' | 'input'>): string {
  return call.type === 'function_call' ? call.arguments : call.input;
}

function isClientToolResult(item: InputItem): item is FunctionCallOutputItem | CustomToolCallOutputItem {
  return item.type === 'function_call_output' || item.type === 'custom_tool_call_output';
}

/** The public value that standard Chat/Messages/Responses clients echo. */
export interface PublicToolReplayCall {
  readonly publicCallId: string;
  readonly nativeCallId: string;
  readonly name: string;
  /** Set for a custom tool's call, whose arguments are its free-form input. */
  readonly custom?: true;
  /** Exact native argument bytes retained for provider replay. */
  readonly nativeArguments: string;
  /** Client dialect's lossless tool-call argument representation. */
  readonly arguments: string;
  /**
   * Defaults the minting request's tool schema declared for this call's
   * optional properties. A record written before custody captured them carries
   * none and tolerates no added member.
   */
  readonly argumentDefaults?: ToolArgumentDefaults;
}

export interface PublicToolReplayStore {
  getPublicToolTurn(recordId: string, ownerKey: string): Promise<PublicToolTurnRecord | undefined>;
  reservePublicToolTurn(request: PublicToolReplayWriteRequest): Promise<PublicToolReplayWriteReservation>;
}

export interface PublicToolReplayWriteRequest {
  readonly ownerKey: string;
  readonly recordId: string;
  readonly maximumBytes: number;
  readonly expiresAt: number;
}

export interface PublicToolReplayWriteReservation {
  commit(record: PublicToolTurnRecord): Promise<void>;
  release(): Promise<void>;
}

export type PublicToolReplayRootAuthority = Omit<PublicToolReplayAuthority, 'servingGroupId' | 'deploymentId'>;

/** Authority available before provider selection; it cannot nominate a serving deployment. */
export interface PublicToolReplayScope {
  readonly ownerKey: string;
  readonly authority: PublicToolReplayRootAuthority;
  /** Gateway-injected clock for deterministic expiry checks. */
  readonly now?: () => number;
}

/** Pre-dispatch bounded reservation inputs only. */
export interface PublicToolReplayReservationScope extends PublicToolReplayScope {
  readonly expiresAt: number;
}

export interface PublicToolReplayNativeTurn {
  readonly history: readonly InputItem[];
  /** Private native assistant grouping in `history`. */
  readonly assistantMessageId: string;
  /** Public projection grouping; omitted only when both identities are equal. */
  readonly publicAssistantMessageId?: string;
  /** Exact public projection supplied by the selected dialect codec. */
  readonly visibleContent: readonly { readonly type: 'output_text'; readonly text: string }[];
  /** Exact full public canonical history through this assistant turn. */
  readonly visibleHistory: readonly InputItem[];
  /** Captured after the compiled Engine selected the actual native serving route. */
  readonly authority: PublicToolReplayAuthority;
  readonly servingReceipt: CompiledDeploymentServingReceipt;
  /** Proven live native lease expiry; custody cannot outlive it. */
  readonly nativeLeaseExpiresAt: number;
  readonly ancestry?: readonly string[];
  /** Tool schemas of the request that produced this turn; they pin its defaults. */
  readonly tools?: readonly ToolDefinition[] | null;
}

export interface PublicToolReplayReservation {
  readonly scope: PublicToolReplayReservationScope;
  readonly recordId: string;
  readonly commit: PublicToolReplayWriteReservation['commit'];
  readonly release: PublicToolReplayWriteReservation['release'];
}

export interface PreparedPublicToolReplay {
  readonly reservation: PublicToolReplayReservation;
  readonly record: PublicToolTurnRecord;
  /** Ordered public IDs for codec projection; no native identifier is exposed. */
  readonly toolCalls: readonly PublicToolReplayVisibleCall[];
}

export interface PublicToolReplayVisibleCall {
  readonly id: string;
  readonly name: string;
  readonly custom?: true;
  readonly arguments: string;
}

export interface PublicToolReplayVisibleTurn {
  /** Exact echoed assistant text blocks, in original order. */
  readonly content: readonly { readonly type: 'output_text'; readonly text: string }[];
  /** The full echoed assistant tool-call structure, in its original order. */
  readonly toolCalls: readonly PublicToolReplayVisibleCall[];
  /** Results may be a strict subset while parallel calls are still outstanding. */
  readonly results: readonly {
    readonly callId: string;
    readonly output: string | readonly InputContentPart[];
    readonly isError?: boolean | null;
    readonly name?: string | null;
  }[];
}

export interface PublicToolReplayRestoreRequest {
  readonly turns: readonly PublicToolReplayVisibleTurn[];
  /** Complete decoded public request: echoed history, current results, then caller input. */
  readonly input: readonly InputItem[];
  /** Caller-owned current suffix, checked against `input` then appended unchanged. */
  readonly currentInput: readonly InputItem[];
}

/**
 * Generic canonical inputs required to prepare a Chat/Messages public tool
 * turn. The gateway supplies decoded public history; the Engine derives its
 * assistant projection and public opaque calls from the selected native turn.
 */
export interface PublicToolReplayCanonicalPreparation {
  readonly reservation: PublicToolReplayReservation;
  readonly publicInput: readonly InputItem[];
  readonly nativeTurn: Omit<PublicToolReplayNativeTurn, 'visibleContent' | 'visibleHistory'>;
}

export interface PublicToolReplayCanonicalRestoreRequest {
  /** Complete decoded public request, including echoed assistant turns. */
  readonly input: readonly InputItem[];
}

export interface RestoredPublicToolReplay {
  readonly input: readonly InputItem[];
  /** The first restored receipt pins the continuing compiled execution. */
  readonly servingReceipt: CompiledDeploymentServingReceipt;
  readonly records: readonly PublicToolTurnRecord[];
}

const utf8 = new TextEncoder();
const AUTHORITY_KEYS = [
  'tenantId', 'configurationRevision', 'configurationContentDigest', 'groupId',
  'servingGroupId', 'clientDialectId',
  'publicModelId', 'semanticOperationId', 'nativeOperationId', 'deploymentId', 'continuationDomainId', 'continuationPolicyId',
] as const;
const RECORD_KEYS = [
  'schemaVersion', 'kind', 'recordId', 'ownerKey', 'authority', 'ancestry',
  'history', 'publicTurn', 'servingReceipt', 'createdAt', 'expiresAt',
] as const;
const STORED_RECORD_KEYS = [...RECORD_KEYS, 'attachments'] as const;
const INLINE_SOURCE_KEYS = ['type', 'mediaType', 'data'] as const;
const STORED_SOURCE_KEYS = ['type', 'mediaType', 'attachment'] as const;
const PUBLIC_TURN_KEYS = ['assistantMessageId', 'nativeAssistantMessageId', 'content', 'visibleHistory', 'toolCalls'] as const;
const PUBLIC_CALL_KEYS = ['publicCallId', 'nativeCallId', 'name', 'nativeArguments', 'arguments'] as const;
const PUBLIC_CALL_OPTIONAL_KEYS = ['argumentDefaults', 'custom'] as const;
const PUBLIC_TOOL_ID_PREFIX = 'tokedex_public_tool_';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GENERATED_CANONICAL_ID = /^(?:resp|msg|rs|call|item)_[0-9a-f]{32}$/i;
const REGENERATING_CLIENT_DIALECTS = new Set([
  'openai.chat-completions',
  'anthropic.messages',
]);

function bytes(value: string): number {
  return utf8.encode(value).byteLength;
}

function object(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(message);
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  message: string,
  optional: readonly string[] = [],
): void {
  if (
    expected.some((name) => !Object.hasOwn(value, name))
    || Object.keys(value).some((key) => !expected.includes(key) && !optional.includes(key))
  ) {
    throw new TypeError(message);
  }
}

function key(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new TypeError(`${name} is invalid.`);
  assertResponseContinuationKey(value, name);
  return value;
}

function finiteTime(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new TypeError(`${name} is invalid.`);
  return value;
}

function parseAuthority(value: unknown): PublicToolReplayAuthority {
  const record = object(value, 'Public tool replay authority is malformed.');
  exactKeys(record, AUTHORITY_KEYS, 'Public tool replay authority is malformed.', ['modelGroupId']);
  const parsed = Object.fromEntries(AUTHORITY_KEYS.map((name) => [name, key(record[name], `Public tool replay authority ${name}`)])) as unknown as PublicToolReplayAuthority;
  return Object.freeze(record.modelGroupId === undefined
    ? parsed
    : { ...parsed, modelGroupId: key(record.modelGroupId, 'Public tool replay authority modelGroupId') });
}

function parseServingReceipt(value: unknown): CompiledDeploymentServingReceipt {
  const receipt = object(value, 'Public tool replay serving receipt is malformed.');
  exactKeys(receipt, ['authority', 'root', 'serving'], 'Public tool replay serving receipt is malformed.');
  const authority = object(receipt.authority, 'Public tool replay serving receipt is malformed.');
  exactKeys(authority, ['tenantId', 'configurationRevision', 'configurationContentDigest'], 'Public tool replay serving receipt is malformed.');
  const root = object(receipt.root, 'Public tool replay serving receipt is malformed.');
  exactKeys(root, ['groupId', 'clientDialectId', 'publicModelId'], 'Public tool replay serving receipt is malformed.');
  const serving = object(receipt.serving, 'Public tool replay serving receipt is malformed.');
  exactKeys(serving, ['groupId', 'deploymentId'], 'Public tool replay serving receipt is malformed.', ['modelGroupId', 'selection', 'credentialAffinity']);
  const credentialAffinity = serving.credentialAffinity;
  assertCredentialAffinity(credentialAffinity);
  return Object.freeze({
    authority: Object.freeze({
      tenantId: key(authority.tenantId, 'Public tool replay receipt tenant'),
      configurationRevision: key(authority.configurationRevision, 'Public tool replay receipt revision'),
      configurationContentDigest: key(authority.configurationContentDigest, 'Public tool replay receipt content digest'),
    }),
    root: Object.freeze({
      groupId: key(root.groupId, 'Public tool replay receipt root group'),
      clientDialectId: key(root.clientDialectId, 'Public tool replay receipt dialect'),
      publicModelId: key(root.publicModelId, 'Public tool replay receipt public model'),
    }),
    serving: Object.freeze({
      ...(serving.modelGroupId === undefined ? {} : { modelGroupId: key(serving.modelGroupId, 'Public tool replay receipt ModelGroup') }),
      groupId: key(serving.groupId, 'Public tool replay receipt serving group'),
      deploymentId: key(serving.deploymentId, 'Public tool replay receipt deployment'),
      ...(credentialAffinity === undefined ? {} : { credentialAffinity }),
      ...(serving.selection === undefined ? {} : { selection: parseServingSelection(serving.selection) }),
    }),
  });
}

function parsePublicCall(value: unknown): PublicToolReplayCall {
  const record = object(value, 'Public tool replay call is malformed.');
  exactKeys(record, PUBLIC_CALL_KEYS, 'Public tool replay call is malformed.', PUBLIC_CALL_OPTIONAL_KEYS);
  const publicCallId = key(record.publicCallId, 'Public tool replay public call ID');
  const nativeCallId = key(record.nativeCallId, 'Public tool replay native call ID');
  const name = key(record.name, 'Public tool replay call name');
  if (typeof record.nativeArguments !== 'string') throw new TypeError('Public tool replay native call arguments are malformed.');
  if (typeof record.arguments !== 'string') throw new TypeError('Public tool replay call arguments are malformed.');
  if (record.argumentDefaults !== undefined && !isToolArgumentDefaults(record.argumentDefaults)) {
    throw new TypeError('Public tool replay call argument defaults are malformed.');
  }
  if (record.custom !== undefined && record.custom !== true) throw new TypeError('Public tool replay call is malformed.');
  const parsed = {
    publicCallId,
    nativeCallId,
    name,
    ...(record.custom === undefined ? {} : { custom: true as const }),
    nativeArguments: record.nativeArguments,
    arguments: record.arguments,
    ...(record.argumentDefaults === undefined ? {} : { argumentDefaults: record.argumentDefaults }),
  };
  const parsedHandle = parsePublicToolCallId(publicCallId);
  if (parsedHandle === undefined) throw new TypeError('Public tool replay public call ID is malformed.');
  return Object.freeze(parsed);
}

function nativeCalls(history: readonly InputItem[], assistantMessageId: string): readonly ClientToolCall[] {
  const calls = history.filter((item): item is ClientToolCall => (
    isClientToolCall(item) && item.assistantMessageId === assistantMessageId
  ));
  if (calls.length === 0) throw new TypeError('Public tool replay history has no assistant tool calls.');
  const ids = new Set<string>();
  for (const call of calls) {
    if (ids.has(call.callId)) throw new TypeError('Public tool replay history has duplicate native call IDs.');
    ids.add(call.callId);
  }
  return calls;
}

function assertPublicHistory(record: PublicToolTurnRecord): void {
  const visible = CanonicalInputSchema.parse(record.publicTurn.visibleHistory);
  if (!Array.isArray(visible)) throw new TypeError('Public tool replay visible history is malformed.');
  assertNoAmbiguousCache(visible);
  for (const item of visible) {
    if ((item.type === 'function_call' || item.type === 'reasoning') && item.providerState !== undefined) {
      throw new TypeError('Public tool replay visible history carries private provider state.');
    }
    if (item.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part.providerState !== undefined) {
          throw new TypeError('Public tool replay visible history carries private provider state.');
        }
      }
    }
  }
}

function assertProjectionMatchesHistory(record: PublicToolTurnRecord): void {
  const calls = nativeCalls(record.history, record.publicTurn.nativeAssistantMessageId);
  assertPublicHistory(record);
  const visibleCalls = record.publicTurn.visibleHistory.filter((item): item is ClientToolCall => (
    isClientToolCall(item) && item.assistantMessageId === record.publicTurn.assistantMessageId
  ));
  if (calls.length !== record.publicTurn.toolCalls.length || visibleCalls.length !== calls.length) throw new TypeError('Public tool replay projection does not cover the native assistant turn.');
  const publicIds = new Set<string>();
  for (let index = 0; index < calls.length; index += 1) {
    const nativeCall = calls[index]!;
    const projection = record.publicTurn.toolCalls[index]!;
    const handle = parsePublicToolCallId(projection.publicCallId);
    if (
      handle === undefined
      || handle.recordId !== record.recordId
      || handle.ordinal !== index
      || publicIds.has(projection.publicCallId)
      || visibleCalls[index]!.callId !== projection.publicCallId
      || visibleCalls[index]!.name !== projection.name
      || visibleCalls[index]!.type !== nativeCall.type
      || clientToolPayload(visibleCalls[index]!) !== projection.arguments
      || projection.nativeCallId !== nativeCall.callId
      || projection.name !== nativeCall.name
      || (projection.custom === true) !== (nativeCall.type === 'custom_tool_call')
      || projection.nativeArguments !== clientToolPayload(nativeCall)
    ) throw new TypeError('Public tool replay projection does not match the native assistant turn.');
    publicIds.add(projection.publicCallId);
  }
}

function publicCallArguments(call: ClientToolCall, clientDialectId: string): string {
  const nativeArguments = clientToolPayload(call);
  if (clientDialectId !== 'anthropic.messages') return nativeArguments;
  if (call.type !== 'function_call') throw new TypeError('Public tool replay custom tool call is not representable on Messages.');
  try {
    return JSON.stringify(canonicalJson(JSON.parse(nativeArguments)));
  } catch {
    throw new TypeError('Public tool replay native arguments are not representable on Messages.');
  }
}

function assertNoAmbiguousCache(items: readonly InputItem[]): void {
  if (itemsWithoutCacheBreakpoints(items) !== items) {
    throw new TypeError('Public tool replay cache boundaries require an explicit semantic mapping.');
  }
}

export function publicToolCallId(recordId: string, ordinal: number): string {
  if (!UUID_PATTERN.test(recordId) || !Number.isSafeInteger(ordinal) || ordinal < 0) {
    throw new ResponseContinuationKeyError('Public tool replay record ID is invalid.');
  }
  return `${PUBLIC_TOOL_ID_PREFIX}${recordId}_${ordinal}`;
}

export function parsePublicToolCallId(value: string): { readonly recordId: string; readonly ordinal: number } | undefined {
  const match = new RegExp(`^${PUBLIC_TOOL_ID_PREFIX}(${UUID_PATTERN.source.slice(1, -1)})_(0|[1-9][0-9]*)$`, 'i').exec(value);
  if (match === null || match[1] === undefined || match[2] === undefined) return undefined;
  const ordinal = Number(match[2]);
  if (!Number.isSafeInteger(ordinal)) return undefined;
  return { recordId: match[1], ordinal };
}

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((name) => Object.hasOwn(value, name));
}

function inlineSource(value: unknown): value is { readonly type: 'base64'; readonly mediaType: string; readonly data: string } {
  return hasExactKeys(value, INLINE_SOURCE_KEYS) && value.type === 'base64'
    && typeof value.mediaType === 'string' && typeof value.data === 'string';
}

function storedSource(value: unknown): value is Record<string, unknown> {
  return hasExactKeys(value, STORED_SOURCE_KEYS) && value.type === 'base64';
}

/**
 * Keeps each distinct inline base64 payload once, in the order a walk first
 * meets it, and puts its place in the table where every source carried it.
 * Members are walked in sorted order, so the writer and reader agree on it.
 */
class AttachmentTable {
  readonly entries: string[] = [];
  readonly #places = new Map<string, number>();

  share(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((entry) => this.share(entry));
    if (typeof value !== 'object' || value === null) return value;
    const members = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(members).sort().map((name) => {
      const member = members[name];
      if (name !== 'source') return [name, this.share(member)];
      // Only opaque JSON could hold this shape, and reading it back would
      // resolve it as a reference.
      if (storedSource(member)) throw new TypeError('Public tool replay history carries an attachment reference.');
      if (!inlineSource(member)) return [name, this.share(member)];
      let attachment = this.#places.get(member.data);
      if (attachment === undefined) {
        attachment = this.entries.length;
        this.entries.push(member.data);
        this.#places.set(member.data, attachment);
      }
      return [name, { type: 'base64', mediaType: member.mediaType, attachment }];
    }));
  }
}

/** Puts the payloads back, accepting only the table `AttachmentTable` writes. */
class AttachmentResolver {
  readonly #entries: readonly string[];
  #introduced = 0;

  constructor(entries: unknown) {
    if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== 'string') || new Set(entries).size !== entries.length) {
      throw new TypeError('Public tool replay attachments are malformed.');
    }
    this.#entries = entries as readonly string[];
  }

  inline(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((entry) => this.inline(entry));
    if (typeof value !== 'object' || value === null) return value;
    const members = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(members).sort().map((name) => {
      const member = members[name];
      if (name !== 'source') return [name, this.inline(member)];
      if (inlineSource(member)) throw new TypeError('Public tool replay history carries an unshared attachment.');
      if (!storedSource(member)) return [name, this.inline(member)];
      const attachment = member.attachment;
      if (
        typeof member.mediaType !== 'string' || typeof attachment !== 'number' || !Number.isSafeInteger(attachment)
        || attachment < 0 || attachment > this.#introduced || attachment >= this.#entries.length
      ) throw new TypeError('Public tool replay attachment reference is malformed.');
      if (attachment === this.#introduced) this.#introduced += 1;
      return [name, { type: 'base64', mediaType: member.mediaType, data: this.#entries[attachment] }];
    }));
  }

  assertComplete(): void {
    if (this.#introduced !== this.#entries.length) throw new TypeError('Public tool replay attachments are malformed.');
  }
}

function storedRecord(record: PublicToolTurnRecord): Record<string, unknown> {
  const attachments = new AttachmentTable();
  const history = attachments.share(record.history);
  const visibleHistory = attachments.share(record.publicTurn.visibleHistory);
  return { ...record, attachments: attachments.entries, history, publicTurn: { ...record.publicTurn, visibleHistory } };
}

/**
 * Whether a tool turn cannot be kept, known before it is dispatched. Its
 * native history so far and its public history, measured as they are stored,
 * are a lower bound on the record, which adds the output and metadata.
 */
export function publicToolTurnExceedsRecord(history: readonly InputItem[], visibleHistory: readonly InputItem[]): boolean {
  const attachments = new AttachmentTable();
  const shared = { history: attachments.share(history), visibleHistory: attachments.share(visibleHistory) };
  return bytes(canonicalStringify({ attachments: attachments.entries, ...shared })) > MAX_RESPONSE_CONTINUATION_RECORD_BYTES;
}

export function parsePublicToolTurnRecord(value: string): PublicToolTurnRecord {
  const stored = object(JSON.parse(value) as unknown, 'Public tool replay record is malformed.');
  exactKeys(stored, STORED_RECORD_KEYS, 'Public tool replay record is malformed.');
  const publicTurn = object(stored.publicTurn, 'Public tool replay public turn is malformed.');
  const attachments = new AttachmentResolver(stored.attachments);
  const record: Record<string, unknown> = { ...stored, history: attachments.inline(stored.history) };
  delete record.attachments;
  record.publicTurn = { ...publicTurn, visibleHistory: attachments.inline(publicTurn.visibleHistory) };
  attachments.assertComplete();
  return parseRecord(record);
}

function parseRecord(value: unknown): PublicToolTurnRecord {
  const record = object(value, 'Public tool replay record is malformed.');
  exactKeys(record, RECORD_KEYS, 'Public tool replay record is malformed.');
  if (record.schemaVersion !== 2 || record.kind !== 'public-tool-turn') throw new TypeError('Public tool replay record is malformed.');
  const recordId = key(record.recordId, 'Public tool replay record ID');
  if (!UUID_PATTERN.test(recordId)) throw new TypeError('Public tool replay record ID is malformed.');
  const ownerKey = key(record.ownerKey, 'Public tool replay owner');
  const authority = parseAuthority(record.authority);
  if (!Array.isArray(record.ancestry)) throw new TypeError('Public tool replay ancestry is malformed.');
  const ancestry = record.ancestry.map((entry) => {
    const parsed = key(entry, 'Public tool replay ancestor');
    if (!UUID_PATTERN.test(parsed)) throw new TypeError('Public tool replay ancestry is malformed.');
    return parsed;
  });
  if (new Set(ancestry).size !== ancestry.length || ancestry.includes(recordId)) throw new TypeError('Public tool replay ancestry is malformed.');
  const history = CanonicalInputSchema.parse(record.history);
  if (!Array.isArray(history)) throw new TypeError('Public tool replay history is malformed.');
  assertNoAmbiguousCache(history);
  const publicTurn = object(record.publicTurn, 'Public tool replay public turn is malformed.');
  exactKeys(publicTurn, PUBLIC_TURN_KEYS, 'Public tool replay public turn is malformed.');
  const assistantMessageId = key(publicTurn.assistantMessageId, 'Public tool replay assistant message ID');
  const nativeAssistantMessageId = key(publicTurn.nativeAssistantMessageId, 'Public tool replay native assistant message ID');
  if (!Array.isArray(publicTurn.content)) throw new TypeError('Public tool replay visible content is malformed.');
  if (!Array.isArray(publicTurn.visibleHistory)) throw new TypeError('Public tool replay visible history is malformed.');
  if (!Array.isArray(publicTurn.toolCalls)) throw new TypeError('Public tool replay calls are malformed.');
  const toolCalls = publicTurn.toolCalls.map(parsePublicCall);
  const servingReceipt = parseServingReceipt(record.servingReceipt);
  const createdAt = finiteTime(record.createdAt, 'Public tool replay creation time');
  const expiresAt = finiteTime(record.expiresAt, 'Public tool replay expiry');
  if (expiresAt <= createdAt) throw new TypeError('Public tool replay expiry is malformed.');
  const parsed: PublicToolTurnRecord = Object.freeze({
    schemaVersion: 2,
    kind: 'public-tool-turn',
    recordId,
    ownerKey,
    authority,
    ancestry: Object.freeze(ancestry),
    history: Object.freeze(history),
    publicTurn: Object.freeze({ assistantMessageId, nativeAssistantMessageId, content: Object.freeze((publicTurn.content as unknown[]).map((part) => {
      const parsed = object(part, 'Public tool replay visible content is malformed.');
      exactKeys(parsed, ['type', 'text'], 'Public tool replay visible content is malformed.');
      if (parsed.type !== 'output_text' || typeof parsed.text !== 'string') throw new TypeError('Public tool replay visible content is malformed.');
      return Object.freeze({ type: 'output_text' as const, text: parsed.text });
    })), visibleHistory: Object.freeze(CanonicalInputSchema.parse(publicTurn.visibleHistory) as readonly InputItem[]), toolCalls: Object.freeze(toolCalls) }),
    servingReceipt,
    createdAt,
    expiresAt,
  });
  assertProjectionMatchesHistory(parsed);
  if (!sameServingReceipt(parsed.authority, parsed.servingReceipt)) {
    throw new TypeError('Public tool replay serving receipt is outside the recorded authority.');
  }
  return parsed;
}

export function parseStoredPublicToolTurn(value: string): PublicToolTurnRecord {
  try {
    return parsePublicToolTurnRecord(value);
  } catch (error) {
    throw new ResponseContinuationCorruptError(error);
  }
}

export function encodePublicToolTurnRecord(record: PublicToolTurnRecord): string {
  const parsed = parseRecord(JSON.parse(canonicalStringify(record)) as unknown);
  const encoded = canonicalStringify(storedRecord(parsed));
  if (bytes(encoded) > MAX_RESPONSE_CONTINUATION_RECORD_BYTES) throw new PublicToolTurnTooLargeError();
  return encoded;
}

function sameRootAuthority(left: PublicToolReplayAuthority, right: PublicToolReplayRootAuthority): boolean {
  return AUTHORITY_KEYS.filter((name) => name !== 'servingGroupId' && name !== 'deploymentId').every((name) => left[name] === right[name])
    && left.modelGroupId === right.modelGroupId;
}

function sameServingReceipt(authority: PublicToolReplayAuthority, receipt: CompiledServingReceipt): boolean {
  return receipt.kind !== 'provider-managed' && receipt.authority.tenantId === authority.tenantId
    && receipt.authority.configurationRevision === authority.configurationRevision
    && receipt.authority.configurationContentDigest === authority.configurationContentDigest
    && receipt.root.groupId === authority.groupId
    && receipt.root.clientDialectId === authority.clientDialectId
    && receipt.root.publicModelId === authority.publicModelId
    && receipt.serving.groupId === authority.servingGroupId
    && receipt.serving.deploymentId === authority.deploymentId
    && receipt.serving.modelGroupId === authority.modelGroupId;
}

function assertScope(scope: PublicToolReplayScope): void {
  key(scope.ownerKey, 'Public tool replay owner');
  const authority = scope.authority as Record<string, unknown>;
  const rootKeys = AUTHORITY_KEYS.filter((name) => name !== 'servingGroupId' && name !== 'deploymentId');
  exactKeys(authority, rootKeys, 'Public tool replay authority is malformed.', ['modelGroupId']);
  for (const name of rootKeys) key(authority[name], `Public tool replay authority ${name}`);
  if (authority.modelGroupId !== undefined) key(authority.modelGroupId, 'Public tool replay authority modelGroupId');
}

function assertReservationScope(scope: PublicToolReplayReservationScope): void {
  assertScope(scope);
  if (!Number.isSafeInteger(scope.expiresAt)) throw new TypeError('Public tool replay expiry is invalid.');
}

function toolArgumentSchemas(tools: readonly ToolDefinition[] | null | undefined): ReadonlyMap<string, JsonValue> {
  const schemas = new Map<string, JsonValue>();
  if (!Array.isArray(tools)) return schemas;
  for (const tool of tools) {
    if (tool.type !== 'function' || tool.parameters === null || tool.parameters === undefined) continue;
    schemas.set(tool.name, tool.parameters);
  }
  return schemas;
}

/** Create an immutable record and standard opaque tool IDs before public projection. */
export function preparePublicToolReplay(
  reservation: PublicToolReplayReservation,
  nativeTurn: PublicToolReplayNativeTurn,
): PreparedPublicToolReplay {
  const scope = reservation.scope;
  assertReservationScope(scope);
  if (scope.expiresAt <= (scope.now ?? Date.now)()) throw new TypeError('Public tool replay expiry is invalid.');
  const authority = parseAuthority(nativeTurn.authority);
  if (!sameRootAuthority(authority, scope.authority) || !sameServingReceipt(authority, nativeTurn.servingReceipt)) {
    throw new TypeError('Public tool replay serving receipt is outside the requested authority.');
  }
  if (!Number.isSafeInteger(nativeTurn.nativeLeaseExpiresAt) || scope.expiresAt > nativeTurn.nativeLeaseExpiresAt) {
    throw new TypeError('Public tool replay expiry exceeds the native continuation lease.');
  }
  const ancestry = nativeTurn.ancestry ?? [];
  if (new Set(ancestry).size !== ancestry.length || ancestry.some((entry) => !UUID_PATTERN.test(entry))) {
    throw new TypeError('Public tool replay ancestry is invalid.');
  }
  const history = CanonicalInputSchema.parse(nativeTurn.history);
  if (!Array.isArray(history)) throw new TypeError('Public tool replay history is invalid.');
  assertNoAmbiguousCache(history);
  const nativeAssistantMessageId = key(nativeTurn.assistantMessageId, 'Public tool replay native assistant message ID');
  const assistantMessageId = key(nativeTurn.publicAssistantMessageId ?? nativeAssistantMessageId, 'Public tool replay assistant message ID');
  const calls = nativeCalls(history, nativeAssistantMessageId);
  const recordId = reservation.recordId;
  const schemas = toolArgumentSchemas(nativeTurn.tools);
  const toolCalls = calls.map((call, ordinal) => {
    const argumentDefaults = call.type === 'function_call' ? declaredToolArgumentDefaults(schemas.get(call.name)) : undefined;
    return Object.freeze({
      publicCallId: publicToolCallId(recordId, ordinal),
      nativeCallId: call.callId,
      name: call.name,
      ...(call.type === 'custom_tool_call' ? { custom: true as const } : {}),
      nativeArguments: clientToolPayload(call),
      arguments: publicCallArguments(call, authority.clientDialectId),
      ...(argumentDefaults === undefined ? {} : { argumentDefaults }),
    });
  });
  const visibleHistory = CanonicalInputSchema.parse(nativeTurn.visibleHistory);
  if (!Array.isArray(visibleHistory)) throw new TypeError('Public tool replay visible history is invalid.');
  const visibleContent = nativeTurn.visibleContent.map((part) => {
    if (part.type !== 'output_text' || typeof part.text !== 'string') throw new TypeError('Public tool replay visible content is invalid.');
    return Object.freeze({ type: 'output_text' as const, text: part.text });
  });
  const { providerKey: _observedKey, ...servingReceipt } = nativeTurn.servingReceipt;
  const record: PublicToolTurnRecord = {
    schemaVersion: 2,
    kind: 'public-tool-turn',
    recordId,
    ownerKey: scope.ownerKey,
    authority,
    ancestry: Object.freeze([...ancestry]),
    history: Object.freeze(history),
    publicTurn: Object.freeze({ assistantMessageId, nativeAssistantMessageId, content: Object.freeze(visibleContent), visibleHistory: Object.freeze(visibleHistory), toolCalls: Object.freeze(toolCalls) }),
    servingReceipt,
    createdAt: (scope.now ?? Date.now)(),
    expiresAt: scope.expiresAt,
  };
  // The shared codec makes a deep immutable validated copy before projection.
  const checked = parseRecord(JSON.parse(canonicalStringify(record)) as unknown);
  return Object.freeze({
    reservation,
    record: checked,
    toolCalls: Object.freeze(checked.publicTurn.toolCalls.map((call) => Object.freeze({
      id: call.publicCallId,
      name: call.name,
      ...(call.custom === undefined ? {} : { custom: call.custom }),
      arguments: call.arguments,
    }))),
  });
}

function generatedPublicCanonicalId(prefix: 'msg' | 'item' | 'call'): string {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '')}`;
}

/**
 * Build the canonical public assistant projection for Chat and Messages. The
 * two protocols do not carry canonical item/group IDs, so this intentionally
 * gives the stored projection decoder-shaped identities; restore validates the
 * later decoded identity topology, never caller-supplied native IDs.
 */
function projectChatOrMessagesAssistantTurn(
  nativeTurn: Omit<PublicToolReplayNativeTurn, 'visibleContent' | 'visibleHistory'>,
  reservation: PublicToolReplayReservation,
  publicInputValue: readonly InputItem[],
): { readonly visibleHistory: readonly InputItem[]; readonly visibleContent: readonly { readonly type: 'output_text'; readonly text: string }[]; readonly publicAssistantMessageId: string } {
  if (!REGENERATING_CLIENT_DIALECTS.has(nativeTurn.authority.clientDialectId)) {
    throw new TypeError('Public tool replay canonical projection requires a dialect-specific Responses projection.');
  }
  const history = CanonicalInputSchema.parse(nativeTurn.history);
  const publicInput = CanonicalInputSchema.parse(publicInputValue);
  if (!Array.isArray(history) || !Array.isArray(publicInput)) throw new TypeError('Public tool replay history is invalid.');
  const calls = nativeCalls(history, nativeTurn.assistantMessageId);
  const publicCallIds = new Map(calls.map((call, ordinal) => [call.callId, publicToolCallId(reservation.recordId, ordinal)]));
  const assistantMessageId = generatedPublicCanonicalId('msg');
  const projected: Record<string, unknown>[] = [];
  const content: { readonly type: 'output_text'; readonly text: string }[] = [];
  for (const item of history) {
    if (item.type === 'message' && item.role === 'assistant' && item.assistantMessageId === nativeTurn.assistantMessageId) {
      if (!Array.isArray(item.content)) throw new TypeError('Public tool replay assistant content is not representable on this client dialect.');
      const projectedParts: Record<string, unknown>[] = [];
      for (const part of item.content) {
        if (part.type !== 'output_text') throw new TypeError('Public tool replay assistant content is not representable on this client dialect.');
        // Match the ordinary Chat SDK ingress shape.  Native item identity,
        // lifecycle, annotations, and provider state do not have a validated
        // public history carrier in this bounded text/tools projection.
        const visiblePart: Record<string, unknown> = { type: 'output_text', text: part.text, annotations: [] };
        projectedParts.push(visiblePart);
        content.push(Object.freeze({ type: 'output_text', text: part.text }));
      }
      projected.push({ type: 'message', role: 'assistant', assistantMessageId, content: projectedParts });
      continue;
    }
    if (isClientToolCall(item) && item.assistantMessageId === nativeTurn.assistantMessageId) {
      const publicCallId = publicCallIds.get(item.callId);
      if (publicCallId === undefined) throw new TypeError('Public tool replay native call projection is invalid.');
      const argumentsText = publicCallArguments(item, nativeTurn.authority.clientDialectId);
      if (item.type === 'custom_tool_call') {
        projected.push({ type: 'custom_tool_call', assistantMessageId, callId: publicCallId, callIdSource: 'provider', name: item.name, input: argumentsText });
        continue;
      }
      let argumentsMalformed = false;
      try {
        JSON.parse(argumentsText);
      } catch {
        argumentsMalformed = true;
      }
      const visibleCall: Record<string, unknown> = {
        type: 'function_call',
        assistantMessageId,
        callId: publicCallId,
        callIdSource: 'provider',
        name: item.name,
        arguments: argumentsText,
        ...(argumentsMalformed ? { argumentsMalformed: true } : {}),
      };
      projected.push(visibleCall);
    }
  }
  // Chat has one text per message, so text a call interrupted comes back joined and before the calls.
  if (nativeTurn.authority.clientDialectId === 'openai.chat-completions' && content.length > 1) {
    const text = content.map((part) => part.text).join('');
    content.splice(0, content.length, Object.freeze({ type: 'output_text', text }));
    projected.splice(0, projected.length,
      { type: 'message', role: 'assistant', assistantMessageId, content: [{ type: 'output_text', text, annotations: [] }] },
      ...projected.filter((item) => item.type !== 'message'));
  }
  const visibleHistory = CanonicalInputSchema.parse([...publicInput, ...projected]);
  if (!Array.isArray(visibleHistory)) throw new TypeError('Public tool replay visible history is invalid.');
  return Object.freeze({ visibleHistory: Object.freeze(visibleHistory), visibleContent: Object.freeze(content), publicAssistantMessageId: assistantMessageId });
}

/**
 * Engine-only adapter for Chat/Messages. Gateways pass their full decoded public
 * input; this module creates the public assistant projection without exposing
 * native call IDs or provider state to an HTTP framing layer.
 */
export function preparePublicToolReplayFromCanonical(
  request: PublicToolReplayCanonicalPreparation,
): PreparedPublicToolReplay {
  const { reservation, nativeTurn } = request;
  const projected = projectChatOrMessagesAssistantTurn(
    nativeTurn,
    reservation,
    request.publicInput,
  );
  return preparePublicToolReplay(reservation, {
    ...nativeTurn,
    publicAssistantMessageId: projected.publicAssistantMessageId,
    visibleContent: projected.visibleContent,
    visibleHistory: projected.visibleHistory,
  });
}

function visibleTurnRecordId(turn: PublicToolReplayVisibleTurn): string {
  if (turn.toolCalls.length === 0) throw new TypeError('Public tool replay turn has no visible tool calls.');
  const first = parsePublicToolCallId(turn.toolCalls[0]!.id);
  if (first === undefined) throw new TypeError('Public tool replay handle is malformed.');
  return first.recordId;
}

function assertVisibleTurn(record: PublicToolTurnRecord, turn: PublicToolReplayVisibleTurn): InputItem[] {
  if (canonicalStringify(turn.content) !== canonicalStringify(record.publicTurn.content)) {
    throw new TypeError('Public tool replay assistant text does not match the recorded turn.');
  }
  if (turn.toolCalls.length !== record.publicTurn.toolCalls.length) {
    throw new TypeError('Public tool replay assistant tool-call structure does not match the recorded turn.');
  }
  const seenResults = new Set<string>();
  for (let index = 0; index < record.publicTurn.toolCalls.length; index += 1) {
    const expected = record.publicTurn.toolCalls[index]!;
    const actual = turn.toolCalls[index];
    if (
      actual === undefined
      || actual.id !== expected.publicCallId
      || actual.name !== expected.name
      || actual.custom !== expected.custom
      || (expected.custom === true
        ? actual.arguments !== expected.arguments
        : !sameToolArguments(
          withoutEchoedArgumentDefaults(actual.arguments, expected.arguments, expected.argumentDefaults),
          expected.arguments,
        ))
    ) {
      throw new TypeError('Public tool replay assistant tool-call structure does not match the recorded turn.');
    }
  }
  const byPublicId = new Map(record.publicTurn.toolCalls.map((call) => [call.publicCallId, call]));
  const results: InputItem[] = [];
  for (const result of turn.results) {
    if (seenResults.has(result.callId)) throw new TypeError('Public tool replay has duplicate tool results.');
    seenResults.add(result.callId);
    const call = byPublicId.get(result.callId);
    if (call === undefined) throw new TypeError('Public tool replay result is not associated with the recorded assistant turn.');
    if (typeof result.output !== 'string') {
      const parsed = CanonicalInputSchema.parse([{ type: 'function_call_output', callId: call.nativeCallId, output: result.output }]);
      if (!Array.isArray(parsed)) throw new TypeError('Public tool replay result is invalid.');
      assertNoAmbiguousCache(parsed);
    }
    const name = result.name == null ? {} : { name: result.name };
    if (call.custom === true) {
      results.push({ type: 'custom_tool_call_output', callId: call.nativeCallId, output: result.output, ...name });
      continue;
    }
    results.push({
      type: 'function_call_output',
      callId: call.nativeCallId,
      output: result.output,
      ...name,
      ...(result.isError === undefined ? {} : { isError: result.isError }),
    });
  }
  return results;
}

function canonicalAssistantTurnOrder(
  items: readonly Record<string, unknown>[],
): readonly Record<string, unknown>[] {
  const ordered: Record<string, unknown>[] = [];
  for (let index = 0; index < items.length;) {
    const turn = items[index]!['assistantMessageId'];
    let end = index + 1;
    if (typeof turn === 'string') while (end < items.length && items[end]!['assistantMessageId'] === turn) end += 1;
    ordered.push(...items
      .slice(index, end)
      .map((item) => ({ item, key: canonicalStringify(item) }))
      .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
      .map((entry) => entry.item));
    index = end;
  }
  return ordered;
}

/**
 * Chat and Messages ingress mint canonical item and assistant grouping IDs on
 * every HTTP decode.  Those identifiers are not public wire references for
 * either dialect, so compare their generated identity topology by position and
 * grouping.  Responses retains every canonical ID exactly because item IDs can
 * be public references there.  Call IDs, names, arguments, and all content
 * remain exact for every dialect.
 *
 * Chat and Messages also carry one assistant turn as an unordered content
 * block list: a client that re-serialises a recorded turn may emit its text
 * before or after the tool calls the provider emitted first.  Sort the items
 * of each assistant turn into canonical-serialisation order so only the order
 * WITHIN a turn is forgiven; turn sequence and every byte of content still
 * compare exactly.
 *
 * Tool-call arguments are compared as the value they encode for every dialect:
 * Messages carries them as a JSON object and a client re-serializes it in its
 * own member order.  Names, identities and every argument value still compare
 * exactly; a carrier that is not JSON keeps byte identity.
 *
 * Both dialects further let one message carry identical text either as a bare
 * string or as a single text block, and a client moves a trailing cache
 * breakpoint between turns, so the same recorded text arrives under either
 * carrier.  Compare the block form of every carrier; the text bytes, role,
 * item order and every tool identity still compare exactly.
 */
function normalizedPublicEcho(
  input: readonly InputItem[],
  clientDialectId: string,
  recorded: ReadonlyMap<string, string>,
  defaults: ReadonlyMap<string, ToolArgumentDefaults>,
): readonly InputItem[] {
  const echoed = input.map((item) => {
    if (item.type !== 'function_call') return item;
    const against = recorded.get(item.callId);
    const argumentsText = against === undefined
      ? item.arguments
      : withoutEchoedArgumentDefaults(item.arguments, against, defaults.get(item.callId));
    return { ...item, arguments: toolArgumentsKey(argumentsText) };
  });
  if (!REGENERATING_CLIENT_DIALECTS.has(clientDialectId)) return echoed;
  const assistantGroups = new Map<string, number>();
  let nextAssistantGroup = 0;
  const normalized = echoed.map((item) => {
    const normalized: Record<string, unknown> = { ...item };
    // Decoder-generated item identities have no Chat/Messages wire carrier.
    // Omit them rather than requiring a fabricated counterpart in the custody
    // record; array position still preserves the item sequence.
    const itemId = normalized.id;
    if (typeof itemId === 'string' && GENERATED_CANONICAL_ID.test(itemId)) delete normalized.id;
    delete normalized.idSource;
    if (normalized.type === 'message' && typeof normalized.content === 'string') {
      normalized.content = normalized.role === 'assistant'
        ? [{ type: 'output_text', text: normalized.content, annotations: [] }]
        : [{ type: 'input_text', text: normalized.content }];
    }
    if (isClientToolResult(item) && typeof normalized.output === 'string') {
      normalized.output = [{ type: 'input_text', text: normalized.output }];
    }
    const assistantMessageId = normalized.assistantMessageId;
    if (typeof assistantMessageId === 'string' && /^msg_[0-9a-f]{32}$/i.test(assistantMessageId)) {
      let group = assistantGroups.get(assistantMessageId);
      if (group === undefined) {
        group = nextAssistantGroup;
        nextAssistantGroup += 1;
        assistantGroups.set(assistantMessageId, group);
      }
      normalized.assistantMessageId = `public-generated-assistant-${group}`;
    }
    return normalized;
  });
  const parsed = CanonicalInputSchema.parse(canonicalAssistantTurnOrder(normalized));
  if (!Array.isArray(parsed)) throw new TypeError('Public tool replay visible history is invalid.');
  return parsed;
}

const NO_ARGUMENT_DEFAULTS: ReadonlyMap<string, ToolArgumentDefaults> = Object.freeze(new Map());

function samePublicEcho(
  actual: readonly InputItem[],
  expected: readonly InputItem[],
  clientDialectId: string,
  defaults: ReadonlyMap<string, ToolArgumentDefaults> = NO_ARGUMENT_DEFAULTS,
): boolean {
  const recorded = new Map<string, string>();
  for (const item of expected) if (item.type === 'function_call') recorded.set(item.callId, item.arguments);
  return canonicalStringify(normalizedPublicEcho(actual, clientDialectId, recorded, defaults))
    === canonicalStringify(normalizedPublicEcho(expected, clientDialectId, recorded, defaults));
}

function publicResultFor(
  record: PublicToolTurnRecord,
  result: InputItem,
): InputItem {
  if (!isClientToolResult(result)) throw new TypeError('Public tool replay result association is invalid.');
  const mapped = record.publicTurn.toolCalls.find((call) => call.nativeCallId === result.callId);
  if (mapped === undefined) throw new TypeError('Public tool replay result association is invalid.');
  return { ...result, callId: mapped.publicCallId };
}

/**
 * The caller's echoed history differs from the projection custody recorded,
 * for example because a client rewrote or compacted earlier turns. It stays a
 * TypeError, so callers that fail closed keep doing so.
 */
export class PublicToolReplayHistoryMismatchError extends TypeError {
  constructor() {
    super('Public tool replay request history does not match the recorded public projection.');
    this.name = 'PublicToolReplayHistoryMismatchError';
  }
}

/**
 * Resolve explicit opaque IDs, validate scope/ancestry and reconstruct native
 * function-call IDs plus provider state from immutable server custody.
 */
export async function restorePublicToolReplay(
  scope: PublicToolReplayScope,
  request: PublicToolReplayRestoreRequest,
  store: PublicToolReplayStore,
): Promise<RestoredPublicToolReplay> {
  assertScope(scope);
  if (!Array.isArray(request.turns) || request.turns.length === 0) throw new TypeError('Public tool replay request has no recorded turns.');
  const records: PublicToolTurnRecord[] = [];
  const argumentDefaults = new Map<string, ToolArgumentDefaults>();
  const appendedResults: InputItem[][] = [];
  const seenRecords = new Set<string>();
  for (const turn of request.turns) {
    const recordId = visibleTurnRecordId(turn);
    if (seenRecords.has(recordId)) throw new TypeError('Public tool replay repeats a recorded assistant turn.');
    seenRecords.add(recordId);
  }
  const at = (scope.now ?? Date.now)();
  const resolve = async (turn: PublicToolReplayVisibleTurn) => {
    const record = await store.getPublicToolTurn(visibleTurnRecordId(turn), scope.ownerKey);
    if (record === undefined || record.expiresAt <= at) throw new ResponseContinuationKeyError('Public tool replay handle is unknown, expired, or not owned by this principal.');
    if (!sameRootAuthority(record.authority, scope.authority) || record.ownerKey !== scope.ownerKey) {
      throw new ResponseContinuationKeyError('Public tool replay handle is outside the requested authority.');
    }
    return record;
  };
  // The newest record's ancestry names the turns it was restored from. A turn
  // recorded after an unrestored history mismatch has none, so the handles
  // before its chain stay plain public history and are never resolved.
  const newestTurn = request.turns.at(-1)!;
  const newest = await resolve(newestTurn);
  const chainTurns = request.turns.slice(Math.max(0, request.turns.length - newest.ancestry.length - 1));
  const chain: PublicToolTurnRecord[] = [];
  for (const turn of chainTurns) chain.push(turn === newestTurn ? newest : await resolve(turn));
  // A client that dropped or rewrote an earlier turn no longer submits that
  // chain. Like any other rewritten history, it goes on unrestored.
  const expectedChain = [...newest.ancestry, newest.recordId];
  if (chain.length !== expectedChain.length || chain.some((record, index) => record.recordId !== expectedChain[index])) {
    throw new PublicToolReplayHistoryMismatchError();
  }
  for (const [index, record] of chain.entries()) {
    const turn = chainTurns[index]!;
    const expectedAncestry = records.map((entry) => entry.recordId);
    if (record.ancestry.length !== expectedAncestry.length || record.ancestry.some((entry, index) => entry !== expectedAncestry[index])) {
      throw new ResponseContinuationKeyError('Public tool replay ancestry does not match the submitted history.');
    }
    appendedResults.push(assertVisibleTurn(record, turn));
    for (const call of record.publicTurn.toolCalls) {
      if (call.argumentDefaults !== undefined) argumentDefaults.set(call.publicCallId, call.argumentDefaults);
    }
    records.push(record);
  }
  const latest = records.at(-1)!;
  // A descendant record already captures its ancestors' native history.  Older
  // results must therefore be present there verbatim; appending them again
  // would duplicate a prefix and mutate the conversation.
  const pendingResults: { readonly native: InputItem; readonly public: InputItem }[] = [];
  for (let index = 0; index < appendedResults.length - 1; index += 1) {
    for (const result of appendedResults[index]!) {
      if (!latest.history.some((item) => canonicalStringify(item) === canonicalStringify(result))) {
        // A parallel result may arrive after a descendant assistant turn was
        // already emitted.  Its public position is validated below, then it
        // becomes a new native event after the descendant's stored history.
        pendingResults.push({ native: result, public: publicResultFor(records[index]!, result) });
      }
    }
  }
  const suppliedInput = CanonicalInputSchema.parse(request.input);
  const currentInput = CanonicalInputSchema.parse(request.currentInput);
  if (!Array.isArray(suppliedInput) || !Array.isArray(currentInput)) throw new TypeError('Public tool replay input is invalid.');
  const visiblePrefix = latest.publicTurn.visibleHistory;
  const latestResults = appendedResults.at(-1) ?? [];
  for (const result of latestResults) pendingResults.push({ native: result, public: publicResultFor(latest, result) });
  if (
    suppliedInput.length < visiblePrefix.length
    || !samePublicEcho(
      suppliedInput.slice(0, visiblePrefix.length),
      visiblePrefix,
      scope.authority.clientDialectId,
      argumentDefaults,
    )
  ) {
    throw new PublicToolReplayHistoryMismatchError();
  }
  const suppliedTail = suppliedInput.slice(visiblePrefix.length);
  if (suppliedTail.length < pendingResults.length) throw new TypeError('Public tool replay request omits a submitted tool result.');
  const remainingPending = [...pendingResults];
  const orderedNativeResults: InputItem[] = [];
  for (let index = 0; index < pendingResults.length; index += 1) {
    const submitted = suppliedTail[index]!;
    const matched = remainingPending.findIndex((entry) => samePublicEcho([submitted], [entry.public], scope.authority.clientDialectId));
    if (matched < 0) throw new TypeError('Public tool replay result ordering does not match the submitted public suffix.');
    orderedNativeResults.push(remainingPending[matched]!.native);
    remainingPending.splice(matched, 1);
  }
  if (!samePublicEcho(suppliedTail.slice(pendingResults.length), currentInput, scope.authority.clientDialectId)) {
    throw new PublicToolReplayHistoryMismatchError();
  }
  // Caller-owned current input (including its current cache controls) is never
  // replaced by history custody.  Only the newest pending tool results append.
  const input: readonly InputItem[] = [...latest.history, ...orderedNativeResults, ...currentInput];
  return Object.freeze({ input: Object.freeze(input), servingReceipt: latest.servingReceipt, records: Object.freeze(records) });
}

interface ExtractedPublicToolTurn {
  readonly firstIndex: number;
  readonly assistantMessageId: string;
  readonly content: { readonly type: 'output_text'; readonly text: string }[];
  readonly toolCalls: PublicToolReplayVisibleCall[];
  readonly results: PublicToolReplayVisibleTurn['results'][number][];
}

function isPublicToolCandidate(value: string): boolean {
  return value.startsWith(PUBLIC_TOOL_ID_PREFIX);
}

function extractPublicToolReplayRequest(input: readonly InputItem[]): {
  readonly turns: readonly PublicToolReplayVisibleTurn[];
  readonly currentInput: readonly InputItem[];
} | undefined {
  const groups = new Map<string, ExtractedPublicToolTurn>();
  const calls = new Map<string, ExtractedPublicToolTurn>();
  let lastReplayIndex = -1;
  for (let index = 0; index < input.length; index += 1) {
    const item = input[index]!;
    if (isClientToolCall(item)) {
      if (!isPublicToolCandidate(item.callId)) continue;
      if (parsePublicToolCallId(item.callId) === undefined) throw new TypeError('Public tool replay handle is malformed.');
      let group = groups.get(item.assistantMessageId);
      if (group === undefined) {
        group = {
          firstIndex: index,
          assistantMessageId: item.assistantMessageId,
          content: [],
          toolCalls: [],
          results: [],
        };
        groups.set(item.assistantMessageId, group);
      }
      group.toolCalls.push({ id: item.callId, name: item.name, ...(item.type === 'custom_tool_call' ? { custom: true } : {}), arguments: clientToolPayload(item) });
      calls.set(item.callId, group);
      lastReplayIndex = index;
      continue;
    }
    if (isClientToolResult(item)) {
      if (!isPublicToolCandidate(item.callId)) continue;
      if (parsePublicToolCallId(item.callId) === undefined) throw new TypeError('Public tool replay handle is malformed.');
      const group = calls.get(item.callId);
      if (group === undefined) throw new ResponseContinuationKeyError('Public tool replay result is not associated with an echoed assistant turn.');
      group.results.push({
        callId: item.callId,
        output: item.output,
        ...(item.type === 'custom_tool_call_output' || item.isError === undefined ? {} : { isError: item.isError }),
        ...(item.name == null ? {} : { name: item.name }),
      });
      lastReplayIndex = index;
    }
  }
  if (groups.size === 0) return undefined;
  for (let index = 0; index < input.length; index += 1) {
    const item = input[index]!;
    if (item.type !== 'message' || item.role !== 'assistant') continue;
    const group = groups.get(item.assistantMessageId);
    if (group === undefined) continue;
    if (!Array.isArray(item.content)) throw new TypeError('Public tool replay assistant content is malformed.');
    // Messages may emit tool_use before a sibling text block. Both are the
    // echoed assistant turn, so neither may be reclassified as caller input.
    lastReplayIndex = Math.max(lastReplayIndex, index);
    for (const part of item.content) {
      if (part.type !== 'output_text') throw new TypeError('Public tool replay assistant content is malformed.');
      group.content.push({ type: 'output_text', text: part.text });
    }
  }
  const turns = [...groups.values()]
    .sort((left, right) => left.firstIndex - right.firstIndex)
    .map((group) => Object.freeze({
      content: Object.freeze(group.content),
      toolCalls: Object.freeze(group.toolCalls),
      results: Object.freeze(group.results),
    }));
  return Object.freeze({
    turns: Object.freeze(turns),
    // A zero-result turn may be followed by a caller cancellation/new text.
    // The stored record validates the preceding public prefix; this only
    // identifies the caller-owned suffix after its latest visible tool item.
    currentInput: Object.freeze(lastReplayIndex < 0 ? [] : input.slice(lastReplayIndex + 1)),
  });
}

/**
 * Recognition only: a prefixed handle engages custody so that a malformed one
 * still fails closed inside restoration rather than silently bypassing it.
 */
export function hasPublicToolReplayHandles(input: CanonicalInput): boolean {
  if (!Array.isArray(input)) return false;
  return input.some((item) => {
    if (item === null || typeof item !== 'object') return false;
    return (isClientToolCall(item) || isClientToolResult(item)) && typeof item.callId === 'string' && isPublicToolCandidate(item.callId);
  });
}

/**
 * The root authority of the newest custody record a canonical request names,
 * read before any authority comparison so a ModelGroup can find which of its
 * candidates the record pins. `restorePublicToolReplay` still enforces the
 * full authority against that candidate.
 */
export async function publicToolReplayRecordAuthority(
  ownerKey: string,
  input: CanonicalInput,
  store: PublicToolReplayStore,
  now: () => number = Date.now,
): Promise<PublicToolReplayAuthority | undefined> {
  const parsed = CanonicalInputSchema.parse(input);
  if (!Array.isArray(parsed)) throw new TypeError('Public tool replay input is invalid.');
  const newest = extractPublicToolReplayRequest(parsed)?.turns.at(-1);
  if (newest === undefined) return undefined;
  const record = await store.getPublicToolTurn(visibleTurnRecordId(newest), ownerKey);
  if (record === undefined || record.expiresAt <= now() || record.ownerKey !== ownerKey) {
    throw new ResponseContinuationKeyError('Public tool replay handle is unknown, expired, or not owned by this principal.');
  }
  return record.authority;
}

/**
 * Engine-only ingress adapter. It derives visible turns from canonical input,
 * so Node and Worker never implement their own opaque-ID or assistant-group
 * parsing. A request without a recognized custody handle stays on its normal
 * execution path; malformed recognized handles fail closed.
 */
export async function restorePublicToolReplayFromCanonical(
  scope: PublicToolReplayScope,
  request: PublicToolReplayCanonicalRestoreRequest,
  store: PublicToolReplayStore,
): Promise<RestoredPublicToolReplay | undefined> {
  const input = CanonicalInputSchema.parse(request.input);
  if (!Array.isArray(input)) throw new TypeError('Public tool replay input is invalid.');
  const extracted = extractPublicToolReplayRequest(input);
  if (extracted === undefined) return undefined;
  return restorePublicToolReplay(scope, {
    turns: extracted.turns,
    input,
    currentInput: extracted.currentInput,
  }, store);
}

/**
 * Reserve bounded immutable custody before provider dispatch.  The generated
 * record ID is bound into the store reservation and cannot be swapped at commit.
 */
export async function reservePublicToolReplay(
  scope: PublicToolReplayReservationScope,
  maximumBytes: number,
  store: PublicToolReplayStore,
): Promise<PublicToolReplayReservation> {
  assertReservationScope(scope);
  const recordId = crypto.randomUUID();
  const reservation = await store.reservePublicToolTurn({
    ownerKey: scope.ownerKey,
    recordId,
    maximumBytes,
    expiresAt: scope.expiresAt,
  });
  return Object.freeze({ scope: Object.freeze({ ...scope }), recordId, ...reservation });
}
