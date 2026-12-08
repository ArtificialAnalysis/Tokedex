// Shared by the SCIM suites: a browser's sign-in through a mock provider.

import assert from 'node:assert/strict';
import type { AccessHarness } from '../control-plane.fixtures.js';
import { JSON_POST, json } from '../identity/identity.fixtures.js';
import type { MockIdentity, MockIdp } from '../identity/oidc/mock-idp.fixtures.js';

function hopTarget(html: string): string {
  const match = /content="0;url=([^"]*)"/.exec(html);
  return (match?.[1] ?? '').replace(/&#(\d+);/g, (_all, code: string) => String.fromCharCode(Number(code)));
}

/** A browser's sign-in through `idp` as `identity`: where it lands, and the session cookie set, if any. */
export async function signInThrough(harness: AccessHarness, idp: MockIdp, providerId: string, identity: MockIdentity, intent = 'login', headers: Record<string, string> = JSON_POST): Promise<{ readonly target: string; readonly session: string | undefined }> {
  const started = await harness.request(`/auth/v1/oidc/${providerId}/start`, { method: 'POST', headers, body: JSON.stringify({ intent, ...(intent === 'link' ? { returnTo: '/account/' } : {}) }) });
  assert.equal(started.status, 200, await started.clone().text());
  const txCookie = started.headers.get('set-cookie')!.split(';')[0]!;
  const redirect = new URL(idp.authorize(String((await json(started))['authorizeUrl']), identity));
  const cookie = [txCookie, headers['cookie']].filter((value) => value !== undefined).join('; ');
  const response = await harness.request(`${redirect.pathname}${redirect.search}`, { headers: { cookie } });
  const session = response.headers.getSetCookie().find((value) => value.startsWith('tokedex_s_'))?.split(';')[0];
  return { target: hopTarget(await response.text()), session };
}
