// Resolve generated declarations through workspace compiler paths, never a
// published gateway declaration subpath or gateway source alias.
import type { HttpRequestBody, HttpRequestParams, HttpRequestQuery, HttpResponseBody, HttpResponseFormat, HttpResponseStatus, HttpRoute } from '@tokedex/gateway/http-types';
import type { AccessJson } from '@tokedex/ports';
import type { Context, TypedResponse } from 'hono';
import type { JSONParsed } from 'hono/utils/types';
import { jsonBody, onlyFields, send } from './contract/http.js';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;

export type PilotRoutes = Assert<Equal<HttpRoute,
  | 'GET /control/v1/me'
  | 'POST /control/v1/me/revoke'
  | 'POST /control/v1/cli-sign-in/start'
  | 'POST /control/v1/cli-sign-in/redeem'
  | 'POST /auth/v1/cli-sign-in/lookup'
  | 'POST /auth/v1/cli-sign-in/decide'
  | 'GET /control/v1/catalogue/models'
  | 'GET /auth/v1/session'
  | 'POST /auth/v1/password/login'
  | 'POST /auth/v1/logout'
  | 'GET /control/status'
  | 'GET /control/v1/features'
  | 'GET /control/v1/release'
  | 'GET /control/v1/inference-keys'
  | 'GET /control/v1/inference-keys/:keyId'
  | 'POST /control/v1/inference-keys'
  | 'POST /control/v1/inference-keys/:keyId/revoke'
  | 'POST /control/v1/inference-keys/:keyId/disable'
  | 'POST /control/v1/inference-keys/:keyId/enable'
  | 'POST /control/v1/inference-keys/:keyId/rotate'
  | 'GET /control/keys'
  | 'PUT /control/keys/:name'
  | 'DELETE /control/keys/:name'
>>;
export type PilotStatus = Assert<Equal<HttpResponseStatus<HttpRoute>, 200 | 201 | 204>>;
export type PilotFormat = Assert<Equal<HttpResponseFormat<HttpRoute>, 'json' | 'body'>>;
export type ReleaseBody = Assert<Equal<HttpResponseBody<'GET /control/v1/release'>['object'], 'release'>>;
export type NoGetBody = Assert<Equal<HttpRequestBody<'GET /auth/v1/session'>, never>>;

export type KeyParams = Assert<Equal<HttpRequestParams<'GET /control/v1/inference-keys/:keyId'>, { keyId: string }>>;
export type ListHasNoParams = Assert<Equal<HttpRequestParams<'GET /control/v1/inference-keys'>, never>>;
export type ListHasNoBody = Assert<Equal<HttpRequestBody<'GET /control/v1/inference-keys'>, never>>;
export type DetailHasNoBody = Assert<Equal<HttpRequestBody<'GET /control/v1/inference-keys/:keyId'>, never>>;
export type DetailHasNoQueryReader = Assert<Equal<HttpRequestQuery<'GET /control/v1/inference-keys/:keyId'>, never>>;
export type KeyReadStatus = Assert<Equal<HttpResponseStatus<'GET /control/v1/inference-keys' | 'GET /control/v1/inference-keys/:keyId'>, 200>>;
export type KeyReadFormat = Assert<Equal<HttpResponseFormat<'GET /control/v1/inference-keys' | 'GET /control/v1/inference-keys/:keyId'>, 'json'>>;
export const keyParams: HttpRequestParams<'GET /control/v1/inference-keys/:keyId'> = { keyId: 'synthetic-key' };
// @ts-expect-error The registered path requires a string keyId, not a numeric id.
export const wrongKeyParams: HttpRequestParams<'GET /control/v1/inference-keys/:keyId'> = { keyId: 42 };

type KeyQuery = HttpRequestQuery<'GET /control/v1/inference-keys'>;
export const emptyKeyQuery: KeyQuery = {};
export const wireKeyQuery: KeyQuery = { status: 'active,disabled', limit: '0x2', includePlayground: 'false', outsideLimits: '', owner: 'self', heldBy: 'self', workspaceId: 'synthetic-workspace', tag: 'Example', q: 'EXAMPLE', expiring: '7d', idle: '12h', cursor: 'opaque', unknown: 'ignored' };
export type QueryLimit = Assert<Equal<KeyQuery['limit'], string | undefined>>;
export type QueryDuration = Assert<Equal<KeyQuery['expiring'] | KeyQuery['idle'], string | undefined>>;
// @ts-expect-error Query limits are wire strings, not normalized integers.
export const wrongKeyLimit: KeyQuery = { limit: 2 };
// @ts-expect-error Query booleans are strings, not normalized booleans.
export const wrongKeyBoolean: KeyQuery = { includePlayground: false };
// @ts-expect-error Normalized duration fields are not numeric wire inputs.
export const wrongKeyDuration: KeyQuery = { idleForMs: 43_200_000 };
// @ts-expect-error First-value fields do not model repeated query values as arrays.
export const wrongKeyRepeated: KeyQuery = { limit: ['2', '3'] };

declare const directory: HttpResponseBody<'GET /control/v1/inference-keys'>;
export const directoryObject: 'list' = directory.object;
export const nextKeyCursor: string | null = directory.page.next;
export const keyPageLimit: number = directory.page.limit;
export const hasMoreKeys: boolean = directory.page.hasMore;
declare const key: HttpResponseBody<'GET /control/v1/inference-keys/:keyId'>;
export type DirectoryItem = Assert<Equal<typeof directory.data[number], typeof key>>;
export type SharedKeyObjects = Assert<Equal<typeof key.object, 'inference_key' | 'management_key'>>;
export const keyCreated: string = key.createdAt;
export const keyUpdated: string = key.updatedAt;
export const keyExpiry: string | null = key.expiresAt;
export const keyLastUsed: string | null = key.lastUsedAt;
export const keySecretCreated: string = key.secrets[0]!.createdAt;
export const keySecretExpiry: string | null = key.secrets[0]!.notAfter;
export type SecretMetadataFields = Assert<Equal<keyof typeof key.secrets[number], 'generation' | 'state' | 'format' | 'createdAt' | 'notAfter' | 'retiredAt' | 'lastUsedAt'>>;
// The emitted shared-policy branches each carry a structurally identical dictionary.
export type KeyExtensions = Assert<Equal<typeof key.extensions[string], AccessJson>>;
// @ts-expect-error Extension metadata is JSON, never an arbitrary executable value.
export const invalidKeyExtensions: typeof key.extensions = { fixture: () => 'not JSON' };
// @ts-expect-error Recursive JSON leaves also reject nested executable values.
export const invalidNestedKeyExtensions: typeof key.extensions = { fixture: { nested: [() => 'not JSON'] } };
if ('allowedModels' in key) key.allowedModels satisfies readonly string[] | null;
if ('grants' in key) key.grants satisfies readonly unknown[] | null;
// @ts-expect-error Shared handler inference does not claim an inference-only projection.
export const inferenceOnlyObject: 'inference_key' = key.object;
// @ts-expect-error Reads never disclose the token.
key.token;
// @ts-expect-error Secret metadata never discloses its verifier.
key.secrets[0]!.verifier;
// @ts-expect-error Wire timestamps are not normalized milliseconds.
export const numericKeyCreated: number = key.createdAt;
// @ts-expect-error Management registrations are not migrated by this slice.
export type UncoveredManagement = HttpResponseBody<'GET /control/v1/management-keys'>;
// @ts-expect-error Other key mutations are not migrated by this slice.
export type UncoveredKeyWrite = HttpRequestBody<'PATCH /control/v1/inference-keys/:keyId'>;

export type MintStatus = Assert<Equal<HttpResponseStatus<'POST /control/v1/inference-keys'>, 201>>;
export type RevokeStatus = Assert<Equal<HttpResponseStatus<'POST /control/v1/inference-keys/:keyId/revoke'>, 200>>;
export type RevokeParams = Assert<Equal<HttpRequestParams<'POST /control/v1/inference-keys/:keyId/revoke'>, { keyId: string }>>;
export type ToggleStatus = Assert<Equal<HttpResponseStatus<'POST /control/v1/inference-keys/:keyId/disable' | 'POST /control/v1/inference-keys/:keyId/enable'>, 200>>;
export type DisableParams = Assert<Equal<HttpRequestParams<'POST /control/v1/inference-keys/:keyId/disable'>, { keyId: string }>>;
export type EnableParams = Assert<Equal<HttpRequestParams<'POST /control/v1/inference-keys/:keyId/enable'>, { keyId: string }>>;
export type ToggleHasNoParser = Assert<Equal<HttpRequestBody<'POST /control/v1/inference-keys/:keyId/disable' | 'POST /control/v1/inference-keys/:keyId/enable'>, never>>;
declare const disabled: HttpResponseBody<'POST /control/v1/inference-keys/:keyId/disable'>;
declare const enabled: HttpResponseBody<'POST /control/v1/inference-keys/:keyId/enable'>;
export const disablePropagation: number = disabled.propagation.boundMs;
// @ts-expect-error Only disable reports a propagation bound.
enabled.propagation;
export type RotateStatus = Assert<Equal<HttpResponseStatus<'POST /control/v1/inference-keys/:keyId/rotate'>, 201>>;
export type RotateParams = Assert<Equal<HttpRequestParams<'POST /control/v1/inference-keys/:keyId/rotate'>, { keyId: string }>>;
export type RotateGrace = Assert<Equal<HttpRequestBody<'POST /control/v1/inference-keys/:keyId/rotate'>['grace'], 'now' | '1h' | '24h' | '7d' | null | undefined>>;
export type RotateEndsGrace = Assert<Equal<HttpRequestBody<'POST /control/v1/inference-keys/:keyId/rotate'>['endPreviousGrace'], boolean | null | undefined>>;
declare const rotated: HttpResponseBody<'POST /control/v1/inference-keys/:keyId/rotate'>;
export const rotatedToken: string = rotated.token;
export const rotatedGeneration: number | null = rotated.rotated.generation;
export const previousGeneration: number | null = rotated.rotated.previousGeneration;
export const previousNotAfter: string | null = rotated.rotated.previousNotAfter;
export type RotatedMetadataFields = Assert<Equal<keyof typeof rotated.rotated, 'generation' | 'previousGeneration' | 'previousNotAfter'>>;
export type ProviderSetParams = Assert<Equal<HttpRequestParams<'PUT /control/keys/:name'>, { name: string }>>;
export type ProviderRemoveParams = Assert<Equal<HttpRequestParams<'DELETE /control/keys/:name'>, { name: string }>>;
export type ProviderStatuses = Assert<Equal<HttpResponseStatus<'GET /control/keys' | 'PUT /control/keys/:name' | 'DELETE /control/keys/:name'>, 200>>;
export const inferenceDraft: HttpRequestBody<'POST /control/v1/inference-keys'> = { name: 'Synthetic key', allowedModels: null };
export const expiryDraft: HttpRequestBody<'POST /control/v1/inference-keys'> = { name: 'Synthetic key', allowedModels: [], secretless: true, expiresAt: '2027-01-01T00:00:00Z' };
export const defaultRevoke: HttpRequestBody<'POST /control/v1/inference-keys/:keyId/revoke'> = {};
export const compromisedRevoke: HttpRequestBody<'POST /control/v1/inference-keys/:keyId/revoke'> = { reason: 'compromised' };
export const defaultRotate: HttpRequestBody<'POST /control/v1/inference-keys/:keyId/rotate'> = {};
export const endingRotate: HttpRequestBody<'POST /control/v1/inference-keys/:keyId/rotate'> = { grace: 'now', endPreviousGrace: true };
export const providerValue: HttpRequestBody<'PUT /control/keys/:name'> = { value: 'synthetic-placeholder' };
export type BindingSource = Assert<Equal<HttpResponseBody<'GET /control/keys'>[number]['source'], 'store' | 'environment' | 'unset'>>;
// @ts-expect-error Model policy is mandatory, even for an unrestricted key.
export const missingPolicy: HttpRequestBody<'POST /control/v1/inference-keys'> = { name: 'Synthetic key' };
// @ts-expect-error Expiry travels as a wire timestamp, not normalized milliseconds.
export const normalizedExpiry: HttpRequestBody<'POST /control/v1/inference-keys'> = { name: 'Synthetic key', allowedModels: null, expiresAt: 42 };
// @ts-expect-error The route parser refuses unknown body fields.
export const unknownCreate: HttpRequestBody<'POST /control/v1/inference-keys'> = { name: 'Synthetic key', allowedModels: null, token: 'synthetic-placeholder' };
// @ts-expect-error Caller revocation cannot use a sweep-only reason.
export const sweepRevoke: HttpRequestBody<'POST /control/v1/inference-keys/:keyId/revoke'> = { reason: 'policy' };
// @ts-expect-error Rotation grace is one of the gateway's named windows, not a duration.
export const durationRotate: HttpRequestBody<'POST /control/v1/inference-keys/:keyId/rotate'> = { grace: '12h' };
// @ts-expect-error The rotate parser refuses unknown body fields.
export const unknownRotate: HttpRequestBody<'POST /control/v1/inference-keys/:keyId/rotate'> = { token: 'synthetic-placeholder' };
// @ts-expect-error Provider input is a string, not a numeric value.
export const numericProviderValue: HttpRequestBody<'PUT /control/keys/:name'> = { value: 42 };

export type LogoutStatus = Assert<Equal<HttpResponseStatus<'POST /auth/v1/logout'>, 204>>;
export type LogoutBody = Assert<Equal<HttpResponseBody<'POST /auth/v1/logout'>, null>>;
export type LogoutFormat = Assert<Equal<HttpResponseFormat<'POST /auth/v1/logout'>, 'body'>>;
export type NoLogoutParser = Assert<Equal<HttpRequestBody<'POST /auth/v1/logout'>, never>>;
// @ts-expect-error Logout has no JSON object reply, not even an empty one.
export const wrongLogoutBody: HttpResponseBody<'POST /auth/v1/logout'> = {};
// @ts-expect-error Gate failures are not successful-handler status variants.
export const wrongLogoutStatus: HttpResponseStatus<'POST /auth/v1/logout'> = 403;

declare const status: HttpResponseBody<'GET /control/status'>;
export type StatusFields = Assert<Equal<keyof typeof status, 'deploymentGroups' | 'modelGroups' | 'keyNames'>>;
export type StatusCode = Assert<Equal<HttpResponseStatus<'GET /control/status'>, 200>>;
export type StatusFormat = Assert<Equal<HttpResponseFormat<'GET /control/status'>, 'json'>>;
export const credentialNames: readonly string[] = status.keyNames;
export const groupEnabled: boolean = status.deploymentGroups[0]!.enabled;
export const groupListed: boolean = status.deploymentGroups[0]!.listed;
export const publicModelId: string = status.modelGroups[0]!.publicModelId;
// @ts-expect-error Status discloses credential names, never their values.
status.keys;

declare const features: HttpResponseBody<'GET /control/v1/features'>;
export type FeaturesFields = Assert<Equal<keyof typeof features, 'object' | 'identityTier' | 'tokenFormat' | 'accessStore' | 'workspaces'>>;
export type FeaturesCode = Assert<Equal<HttpResponseStatus<'GET /control/v1/features'>, 200>>;
export type FeaturesFormat = Assert<Equal<HttpResponseFormat<'GET /control/v1/features'>, 'json'>>;
export const featuresObject: 'features' = features.object;
export const tokenFormat: 'tokedex-v2' = features.tokenFormat;
export const backend: 'sqlite' | 'postgres' | 'memory' | undefined = features.accessStore?.backend;
export const snapshotAge: number | undefined = features.accessStore?.snapshotAgeMs;
export type FeatureStages = Assert<Equal<typeof features.workspaces.stage, 'solo' | 'multi' | 'team' | 'scoped'>>;
if (features.workspaces.stage === 'multi') {
  features.workspaces.switcher satisfies true;
  features.workspaces.pause satisfies true;
}
if (features.workspaces.stage === 'team') features.workspaces.people satisfies true;
if (features.workspaces.stage === 'scoped') features.workspaces.lockedWorkspaceId satisfies string;
if (features.workspaces.stage === 'solo') {
  features.workspaces.defaultName satisfies string;
  // @ts-expect-error A solo feature projection has no team controls.
  features.workspaces.people;
}
// @ts-expect-error A caller without status authority gets no accessStore.
export const alwaysPresentRevision: number = features.accessStore.revision;

declare const me: HttpResponseBody<'GET /control/v1/me'>;
export const principalObject: 'principal' = me.object;
export const principalName: string = me.name;
export const stepUp: string | null | undefined = me.stepUpUntil;
export type PrincipalTime = Assert<Equal<typeof me.stepUpUntil, string | null | undefined>>;
// @ts-expect-error A principal does not disclose a credential.
me.token;
// @ts-expect-error Wire times are strings, not normalized milliseconds.
export const wrongPrincipalTime: number = me.stepUpUntil;

declare const catalogue: HttpResponseBody<'GET /control/v1/catalogue/models'>;
export const listObject: 'list' = catalogue.object;
export const modelObject: 'catalogue_model' = catalogue.data[0]!.object;
export const modelId: string = catalogue.data[0]!.id;
export type CatalogueModelKind = Assert<Equal<typeof catalogue.data[number]['kind'], 'group' | 'model-group' | 'custom'>>;
export const dialect: string = catalogue.data[0]!.clientDialects[0]!;
// @ts-expect-error The catalogue projection has no hand-maintained pricing fields.
catalogue.data[0]!.price;

declare const session: HttpResponseBody<'GET /auth/v1/session'>;
export const sessionObject: 'session' = session.object;
export const created: string = session.session.createdAt;
export const expiry: string = session.session.absoluteExpiresAt;
export const sessionStepUp: string | null = session.session.stepUpUntil;
export type SessionTimes = Assert<Equal<
  typeof session.session.createdAt | typeof session.session.authenticatedAt | typeof session.session.lastSeenAt | typeof session.session.idleExpiresAt | typeof session.session.absoluteExpiresAt,
  string
>>;
// @ts-expect-error Wire times are not Date objects.
export const wrongSessionTime: Date = session.session.authenticatedAt;
// @ts-expect-error The current-session reply has no login activity counter.
session.failedSinceLastSignIn;

declare const login: HttpResponseBody<'POST /auth/v1/password/login'>;
export const failures: number = login.failedSinceLastSignIn;
export const loginCreated: string = login.session.createdAt;
export type LoginFields = Assert<Equal<keyof typeof login, 'object' | 'principal' | 'session' | 'csrfToken' | 'failedSinceLastSignIn'>>;
export type LoginRequestFields = Assert<Equal<keyof HttpRequestBody<'POST /auth/v1/password/login'>, 'email' | 'password'>>;
// Malformed or absent email remains a credential refusal, not a body-type failure.
export const acceptedEmailShapes: HttpRequestBody<'POST /auth/v1/password/login'>[] = [
  { password: 'synthetic fixture' },
  { password: 'synthetic fixture', email: null },
  { password: 'synthetic fixture', email: 42 },
  { password: 'synthetic fixture', email: {} },
];
// @ts-expect-error Login does not disclose the cookie token in its body.
login.token;
export const request: HttpRequestBody<'POST /auth/v1/password/login'> = { email: 'person@example.test', password: 'synthetic fixture' };
// @ts-expect-error Password validation requires a string.
export const wrongPassword: HttpRequestBody<'POST /auth/v1/password/login'> = { email: 'person@example.test', password: 123 };
// @ts-expect-error Unknown JSON fields are refused by the executable parser.
export const wrongField: HttpRequestBody<'POST /auth/v1/password/login'> = { password: 'synthetic fixture', token: 'synthetic fixture' };
// @ts-expect-error The pilot does not claim types for unmigrated routes.
export type Uncovered = HttpResponseBody<'GET /control/compiled/addresses'>;

// Exercise the emitted shared reply declarations, not a copied helper signature.
type ReplyBody<Reply> = Reply extends TypedResponse<infer Body, infer _Status, infer _Format> ? Body : never;
type ReplyStatus<Reply> = Reply extends TypedResponse<infer _Body, infer Status, infer _Format> ? Status : never;
declare const context: Context;
export const keyReply = send(context, key);
export const explicitKeyReply = send(context, key, 201);
export type KeyReplyExtensions = Assert<Equal<ReplyBody<typeof keyReply>['extensions'][string], AccessJson>>;
export type ExplicitKeyReplyExtensions = Assert<Equal<ReplyBody<typeof explicitKeyReply>['extensions'][string], AccessJson>>;
export type DefaultReplyStatus = Assert<Equal<ReplyStatus<typeof keyReply>, 200>>;
export type ExplicitReplyStatus = Assert<Equal<ReplyStatus<typeof explicitKeyReply>, 201>>;
export const nestedKeyExtensions: typeof key.extensions = { fixture: { nested: ['example', null, true, 42, { deeper: ['value'] }] } };
const readonlyJson = { extensions: nestedKeyExtensions, values: ['fixture', null, { nested: [true, 42] }] } as const;
export const readonlyReply = send(context, readonlyJson);
export type ReadonlyValues = Assert<Equal<ReplyBody<typeof readonlyReply>['values'], readonly AccessJson[]>>;
declare const mutableValues: string[];
declare const readonlyValues: readonly string[];
declare const mutableTuple: [string, number];
export const mutableValuesReply = send(context, { values: mutableValues });
export const readonlyValuesReply = send(context, { values: readonlyValues }, 201);
export const mutableTupleReply = send(context, { values: mutableTuple });
export type MutableValues = Assert<Equal<ReplyBody<typeof mutableValuesReply>['values'], string[]>>;
export type ReadonlyArrayValues = Assert<Equal<ReplyBody<typeof readonlyValuesReply>['values'], readonly string[]>>;
export type MutableTupleValues = Assert<Equal<ReplyBody<typeof mutableTupleReply>['values'], AccessJson[]>>;

export const datedReply = send(context, { createdAt: new Date(0) });
export const explicitDatedReply = send(context, { createdAt: new Date(0) }, 201);
export type SerializedDate = Assert<Equal<ReplyBody<typeof datedReply>['createdAt'], string>>;
export type ExplicitSerializedDate = Assert<Equal<ReplyBody<typeof explicitDatedReply>['createdAt'], string>>;
const customJson = { toJSON() { return { rendered: 'fixture' }; } };
export const customReply = send(context, customJson);
export const explicitCustomReply = send(context, customJson, 201);
export type SerializedCustom = Assert<Equal<ReplyBody<typeof customReply>, { rendered: string }>>;
export type ExplicitSerializedCustom = Assert<Equal<ReplyBody<typeof explicitCustomReply>, { rendered: string }>>;
export const executableReply = send(context, { custom: customJson, run: () => true, nested: { keep: 'fixture', run: () => true } }, 201);
export type SerializedExecutables = Assert<Equal<ReplyBody<typeof executableReply>, { readonly custom: { rendered: string }; readonly nested: { readonly keep: 'fixture' } }>>;

declare const hidden: unique symbol;
export const symbolReply = send(context, { keep: 'fixture', [hidden]: () => true, nested: { keep: 42, [hidden]: 'discarded' } });
export type SerializedSymbols = Assert<Equal<ReplyBody<typeof symbolReply>, { readonly keep: 'fixture'; readonly nested: { readonly keep: 42 } }>>;
export const undefinedReply = send(context, { omitted: undefined, entries: [undefined, 'fixture'] as const }, 202);
export type SerializedUndefined = Assert<Equal<ReplyBody<typeof undefinedReply>, { readonly entries: readonly [null, 'fixture'] }>>;
declare const customArray: readonly string[] & { toJSON(): string };
export const arrayReply = send(context, { entries: customArray }, 201);
export type SerializedArrayCustom = Assert<Equal<ReplyBody<typeof arrayReply>, { readonly entries: string }>>;
declare const decoratedArray: readonly string[] & { readonly discarded: 'fixture'; readonly [hidden]: () => true };
export const decoratedArrayReply = send(context, { entries: decoratedArray });
export type SerializedArrayProperties = Assert<Equal<ReplyBody<typeof decoratedArrayReply>, { readonly entries: readonly string[] }>>;
declare const decoratedTuple: readonly ['fixture'] & { readonly discarded: 'fixture'; readonly [hidden]: () => true };
export const decoratedTupleReply = send(context, { entries: decoratedTuple });
export type SerializedTupleProperties = Assert<Equal<ReplyBody<typeof decoratedTupleReply>, { readonly entries: readonly AccessJson[] }>>;

const negativeIndexTuple = Object.assign(['fixture'] as const, { '-1': 'discarded-negative' as const });
const fractionalIndexTuple = Object.assign(['fixture'] as const, { '0.5': 'discarded-fractional' as const });
const paddedIndexTuple = Object.assign(['fixture'] as const, { '01': 'discarded-padded' as const });
const exponentIndexTuple = Object.assign(['fixture'] as const, { '1e0': 'discarded-exponent' as const });
export const negativeIndexReply = send(context, { entries: negativeIndexTuple });
export const fractionalIndexReply = send(context, { entries: fractionalIndexTuple }, 201);
export const paddedIndexReply = send(context, { entries: paddedIndexTuple });
export const exponentIndexReply = send(context, { entries: exponentIndexTuple }, 201);
export type NegativeIndexProperties = Assert<Equal<ReplyBody<typeof negativeIndexReply>, { readonly entries: readonly AccessJson[] }>>;
export type FractionalIndexProperties = Assert<Equal<ReplyBody<typeof fractionalIndexReply>, { readonly entries: readonly AccessJson[] }>>;
export type PaddedIndexProperties = Assert<Equal<ReplyBody<typeof paddedIndexReply>, { readonly entries: readonly AccessJson[] }>>;
export type ExponentIndexProperties = Assert<Equal<ReplyBody<typeof exponentIndexReply>, { readonly entries: readonly AccessJson[] }>>;
type NumericDecoratedKeys =
  | keyof ReplyBody<typeof negativeIndexReply>['entries']
  | keyof ReplyBody<typeof fractionalIndexReply>['entries']
  | keyof ReplyBody<typeof paddedIndexReply>['entries']
  | keyof ReplyBody<typeof exponentIndexReply>['entries'];
export type NoDeclaredNumericProperties = Assert<Equal<Extract<NumericDecoratedKeys, '-1' | '0.5' | '01' | '1e0'>, never>>;

const positiveIndexTuple = Object.assign(['fixture'] as const, { '1': 'second' as const });
const sparseIndexTuple = Object.assign(['fixture'] as const, { '3': 'fourth' as const });
export const positiveIndexReply = send(context, { entries: positiveIndexTuple });
export const sparseIndexReply = send(context, { entries: sparseIndexTuple }, 201);
// Actual JSON bodies include attached canonical indices and nulls for holes.
export const positiveIndexWire: ReplyBody<typeof positiveIndexReply> = { entries: ['fixture', 'second'] };
export const sparseIndexWire: ReplyBody<typeof sparseIndexReply> = { entries: ['fixture', null, null, 'fourth'] };
export type PositiveIndexElements = Assert<Equal<ReplyBody<typeof positiveIndexReply>['entries'], readonly AccessJson[]>>;
export type SparseIndexElements = Assert<Equal<ReplyBody<typeof sparseIndexReply>['entries'], readonly AccessJson[]>>;
// @ts-expect-error Broad tuple wire elements remain JSON, never functions.
export const invalidPositiveIndexWire: ReplyBody<typeof positiveIndexReply> = { entries: [() => 'not JSON'] };

const stringIndexArray = Object.assign(['fixture'] as string[], { '1': 42 as const });
const numericIndexArray = Object.assign(['fixture'] as string[], { 1: 42 as const });
const sparseIndexArray = Object.assign(['fixture'] as string[], { '3': 42 as const });
export const stringIndexArrayReply = send(context, { entries: stringIndexArray });
export const numericIndexArrayReply = send(context, { entries: numericIndexArray }, 201);
export const sparseIndexArrayReply = send(context, { entries: sparseIndexArray });
// Explicit indices on ordinary arrays are an inherited Hono limitation, not
// stronger element promises introduced by interface compatibility normalization.
export type StringIndexMatchesHono = Assert<Equal<ReplyBody<typeof stringIndexArrayReply>['entries'], JSONParsed<typeof stringIndexArray>>>;
export type NumericIndexMatchesHono = Assert<Equal<ReplyBody<typeof numericIndexArrayReply>['entries'], JSONParsed<typeof numericIndexArray>>>;
export type SparseIndexMatchesHono = Assert<Equal<ReplyBody<typeof sparseIndexArrayReply>['entries'], JSONParsed<typeof sparseIndexArray>>>;
// @ts-expect-error Hono also rejects the number in this actual string-index wire body.
export const inheritedStringIndexWire: JSONParsed<typeof stringIndexArray> = ['fixture', 42];
// @ts-expect-error Hono also rejects the number in this actual numeric-index wire body.
export const inheritedNumericIndexWire: JSONParsed<typeof numericIndexArray> = ['fixture', 42];
// @ts-expect-error Hono also rejects null holes and the number in this actual sparse wire body.
export const inheritedSparseIndexWire: JSONParsed<typeof sparseIndexArray> = ['fixture', null, null, 42];

export async function readsABody(c: Context): Promise<unknown> {
  const body = await jsonBody(c);
  // @ts-expect-error A route refuses the fields it doesn't take before it reads one.
  void body.name;
  onlyFields(body, ['name']);
  return body.name;
}
