// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseAuthConfig } from '../../../src/user-management/shared.js';
import { LoginCard } from './login-card.js';

const SSO = { type: 'oidc', id: 'dex', displayName: 'Dex' };
const PASSWORD = { type: 'password', breakGlassOnly: false, minLength: 8 };
const BEARER = { type: 'bearer', accepts: ['management_key', 'master_key'] };

function card(document: { readonly methods: readonly unknown[]; readonly firstRun: boolean }, initialError = '', { reentry = false } = {}): string {
  const config = parseAuthConfig({ object: 'auth_config', ...document })!;
  return renderToStaticMarkup(<LoginCard config={config} initialError={initialError} reentry={reentry} onSignedIn={() => undefined} />);
}

describe('the sign-in card on a first run', () => {
  const html = card({ methods: [SSO, PASSWORD, BEARER], firstRun: true });




  it('says where each install keeps the master key, in a tooltip that starts hidden', () => {
    const toggle = /<button type="button" class="tip-toggle" aria-describedby="([^"]+)">.*?Where do I find it\?<\/button>/.exec(html);
    assert.ok(toggle, 'the button beside the label');
    const tip = new RegExp(`<div id="${toggle[1]}" role="tooltip" class="tip" hidden="">([\\s\\S]*?)</div>`).exec(html);
    assert.ok(tip, 'the tooltip that describes it, hidden until wanted');
    assert.match(tip[1]!, /<code>master-key<\/code> file in the gateway state directory/);
    assert.match(tip[1]!, /<code>~\/\.tokedex<\/code>/);
    assert.match(tip[1]!, /Node with <code>pnpm start<\/code>/);
    assert.match(tip[1]!, /Docker with <code>docker compose up --no-build<\/code>/);
    assert.match(tip[1]!, /<code>docker compose logs gateway<\/code>/);
    assert.match(tip[1]!, /clipboard/);
    assert.match(tip[1]!, /<li>Printed in the terminal you ran it in, once the gateway is up\.<\/li>/, 'the quick start prints it');
    assert.match(tip[1]!, /The gateway never prints it in its logs\./, 'and nothing else does');
    assert.ok(tip[1]!.includes('tdx gateway run'));
    assert.ok(tip[1]!.includes('~/.tokedex/master-key'));
    assert.ok(tip[1]!.includes('docker exec tokedex-gateway cat /home/node/.tokedex/master-key'));
    assert.match(tip[1]!, /Setup guide/);
    assert.ok(toggle.index < html.indexOf('type="password"'), 'the tip comes before the field');
  });


  it('leaves the tip out of the session-expired dialog', () => {
    const reentry = card({ methods: [BEARER], firstRun: true }, '', { reentry: true });
    assert.equal(reentry.includes('Where do I find it?'), false);
    assert.match(reentry, />Continue with master key<\/button>/);
  });


  it('still shows a sign-in error from the address', () => {
    const failed = card({ methods: [SSO, PASSWORD, BEARER], firstRun: true }, 'There is no account for that sign-in yet.');
    assert.match(failed, /role="alert" aria-live="polite" class="login-status login-error"/);
    assert.match(failed, /<strong class="login-error-title">Couldn’t sign in<\/strong>/);
    assert.match(failed, /<p class="login-error-message">There is no account for that sign-in yet\.<\/p>/);
    assert.match(failed, /<svg[^>]*aria-hidden="true"/);
  });

  it('keeps an empty live status without showing an error before sign-in', () => {
    assert.match(html, /role="status" aria-live="polite" class="login-status notice"><\/div>/);
    assert.equal(html.includes('login-error'), false);
  });

});

describe('the lost master key note', () => {
  for (const firstRun of [true, false]) {
    it(`links to the recovery guide and names no command${firstRun ? ' on a first run' : ' once an account exists'}`, () => {
      const html = card({ methods: [PASSWORD, BEARER], firstRun });
      const note = /<p class="login-recovery notice">Lost the master key\? ([\s\S]*?)<\/p>/.exec(html);
      assert.ok(note, 'the note');
      assert.match(note[1]!, /href="\/docs\/recover-access\/#the-master-key-is-lost-or-mismatched"[^>]*>See how to recover access/);
      assert.equal(html.includes('master-key rotate'), false);
    });
  }
});

describe('the sign-in card once an account exists', () => {
  const html = card({ methods: [SSO, PASSWORD, BEARER], firstRun: false });


  it('no longer sends a newcomer to the master key, or explains where it is kept', () => {
    assert.equal(html.includes('First time here?'), false);
    assert.equal(html.includes('You can create a user account later'), false);
    assert.equal(html.includes('Where do I find it?'), false);
    assert.match(html, /<label class="field-label" for="[^"]+">Master key<\/label>/);
    assert.match(html, />Sign in with master key<\/button>/);
  });

  it('names only the master key, never an admin key', () => {
    assert.equal(html.toLowerCase().includes('admin key'), false);
  });

  it('explains the master key beside it, and calls the SSO fallback emergency sign-in', () => {
    assert.match(html, /Use the master key for administrator access\./);
    const ssoOnly = card({ methods: [SSO, { ...PASSWORD, breakGlassOnly: true }, BEARER], firstRun: false });
    assert.match(ssoOnly, /<summary>Emergency sign-in with a password<\/summary>/);
    assert.equal(ssoOnly.toLowerCase().includes('break-glass'), false);
  });

  it('keeps the error and the way back when signing in again inside a dialog', () => {
    const config = parseAuthConfig({ object: 'auth_config', methods: [PASSWORD, BEARER], firstRun: false })!;
    const failed = renderToStaticMarkup(<LoginCard config={config} initialError="Check your email and password, then try again." reentry onCancel={() => undefined} onSignedIn={() => undefined} />);
    assert.match(failed, /role="alert" aria-live="polite"/);
    assert.match(failed, /Couldn’t sign in/);
    assert.match(failed, /Check your email and password, then try again\./);
    assert.match(failed, /<button[^>]*>Cancel<\/button>/);
    assert.equal(failed.includes('<h1>'), false);
  });
});
