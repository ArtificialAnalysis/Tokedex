// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { CliSignInRequestCard, cliSignInCodeComplete, parseCliSignInRequest, type CliSignInRequestView } from './cli-sign-in.js';

const NOW = Date.UTC(2026, 10, 23, 12);
const reply = {
  object: 'cli_sign_in_request', userCode: 'WDJB-MJHT', name: 'tdx on laptop', startedAt: new Date(NOW - 2 * 60_000).toISOString(),
  expiresAt: new Date(NOW + 8 * 60_000).toISOString(), startedFrom: '203.0.113.0/24', sameNetwork: true, tokenLifetimeDays: 30,
  grants: [{ permissions: ['usage.read'], scope: {} }], refusal: null,
};
const card = (request: CliSignInRequestView) => renderToStaticMarkup(
  <CliSignInRequestCard request={request} who="Ada" now={NOW} busy={false} onApprove={() => undefined} onDeny={() => undefined} />);

describe('the CLI sign-in approval page', () => {
  it('reads the lookup reply, and refuses anything else', () => {
    assert.deepEqual(parseCliSignInRequest(reply), {
      userCode: 'WDJB-MJHT', name: 'tdx on laptop', startedAt: reply.startedAt, startedFrom: '203.0.113.0/24', sameNetwork: true, tokenLifetimeDays: 30, refusal: null,
    });
    for (const bad of [null, [], { ...reply, object: 'session' }, { ...reply, name: 7 }, { ...reply, sameNetwork: 'yes' }, { ...reply, refusal: { code: 1 } }]) {
      assert.equal(parseCliSignInRequest(bad), null, JSON.stringify(bad));
    }
  });

  it('takes the code however it is typed, but only in full', () => {
    for (const typed of ['WDJB-MJHT', 'wdjbmjht', 'wdjb mjht']) assert.equal(cliSignInCodeComplete(typed), true, typed);
    for (const typed of ['WDJB-MJH', 'WDJA-MJHT', '']) assert.equal(cliSignInCodeComplete(typed), false, typed);
  });


  it('flags a request from another network, and blocks approval the gateway would refuse', () => {
    const elsewhere = card(parseCliSignInRequest({ ...reply, sameNetwork: false })!);
    assert.match(elsewhere, /different network from this browser/u);
    const refused = card(parseCliSignInRequest({ ...reply, refusal: { code: 'permission_denied', message: 'you hold 10 access tokens' } })!);
    assert.match(refused, /you hold 10 access tokens/u);
    assert.match(refused, /<button type="button" class="btn btn-primary" disabled="">Approve<\/button>/u);
    assert.match(refused, /<button type="button" class="btn">Deny<\/button>/u, 'a refused request can still be denied');
  });
});
