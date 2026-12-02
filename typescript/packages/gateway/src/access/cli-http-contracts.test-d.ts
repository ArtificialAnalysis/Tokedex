// The routes `@tokedex/cli` calls, checked against this gateway's route
// types: build-only workspace contracts, not a published gateway API, and
// never part of the CLI's declarations or runtime.
import type { HttpRequestBody, HttpRequestParams, HttpResponseBody, HttpResponseStatus } from '@tokedex/gateway/http-types';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
type Catalogue = HttpResponseBody<'GET /control/v1/catalogue/models'>;
type Session = HttpResponseBody<'GET /auth/v1/session'>;

export type CatalogueObject = Assert<Equal<Catalogue['object'], 'list'>>;
export type ModelObject = Assert<Equal<Catalogue['data'][number]['object'], 'catalogue_model'>>;
export type SessionDate = Assert<Equal<Session['session']['authenticatedAt'], string>>;
export type SessionStatus = Assert<Equal<HttpResponseStatus<'GET /auth/v1/session'>, 200>>;
// @ts-expect-error A cookie token is not part of a session wire reply.
export type CookieToken = Session['token'];
export type BindingsSource = Assert<Equal<HttpResponseBody<'GET /control/keys'>[number]['source'], 'store' | 'environment' | 'unset'>>;
export type CreateStatus = Assert<Equal<HttpResponseStatus<'POST /control/v1/inference-keys'>, 201>>;
export type RevokeStatus = Assert<Equal<HttpResponseStatus<'POST /control/v1/inference-keys/:keyId/revoke'>, 200>>;
export type ProviderStatus = Assert<Equal<HttpResponseStatus<'GET /control/keys' | 'PUT /control/keys/:name' | 'DELETE /control/keys/:name'>, 200>>;
export type ProviderParams = Assert<Equal<HttpRequestParams<'PUT /control/keys/:name'>, { name: string }>>;
export type RevokeParams = Assert<Equal<HttpRequestParams<'POST /control/v1/inference-keys/:keyId/revoke'>, { keyId: string }>>;
export const createBody: HttpRequestBody<'POST /control/v1/inference-keys'> = { name: 'Synthetic build', allowedModels: null };
export const providerBody: HttpRequestBody<'PUT /control/keys/:name'> = { value: 'synthetic-provider-placeholder' };
export const revokeBody: HttpRequestBody<'POST /control/v1/inference-keys/:keyId/revoke'> = {};
// @ts-expect-error Credential values are strings, not arbitrary JSON.
export const invalidProviderBody: HttpRequestBody<'PUT /control/keys/:name'> = { value: 42 };
// @ts-expect-error The workspace contract does not include unrelated mutations.
export type Uncovered = HttpResponseBody<'PATCH /control/v1/inference-keys/:keyId'>;
// Browser sign-in: the start the CLI reads its code from, the redemption it
// polls, and the self-revocation `auth logout` sends with the token itself.
export type SignInStart = Assert<Equal<HttpResponseBody<'POST /control/v1/cli-sign-in/start'>['object'], 'cli_sign_in_start'>>;
export type SignInRedemption = Assert<Equal<HttpResponseBody<'POST /control/v1/cli-sign-in/redeem'>['status'], 'pending' | 'denied' | 'approved'>>;
export type SelfRevoked = Assert<Equal<HttpResponseBody<'POST /control/v1/me/revoke'>['revoked'], true>>;
