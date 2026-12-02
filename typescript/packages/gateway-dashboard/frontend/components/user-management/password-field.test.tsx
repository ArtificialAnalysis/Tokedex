// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseAuthConfig } from '../../../src/user-management/shared.js';
import { NewPasswordField } from './password-field.js';

const config = parseAuthConfig({ object: 'auth_config', methods: [{ type: 'password', minLength: 10 }] })!;

function field(value: string, error = ''): string {
  return renderToStaticMarkup(<NewPasswordField label="Choose a password" config={config} value={value} onChange={() => undefined} more="Something after." error={error} />);
}

describe('a new-password field', () => {
  it("states the install's rules before anything is typed, and counts nothing yet", () => {
    const html = field('');
    assert.match(html, /<label class="field-label" for="([^"]+)">Choose a password<\/label>/);
    assert.match(html, /At least 10 characters, and not a common password, your name or your email\. Something after\./);
    assert.equal(html.includes('of 10 characters'), false);
    assert.match(html, /type="password"/, 'hidden until asked');
    // Its show/hide control sits inside the field, after the input, and names what it does next.
    const control = /<span class="password-input"><input id="([^"]+)"[^>]*\/><button type="button" class="password-toggle" aria-controls="([^"]+)" aria-pressed="false" aria-label="Show password" title="Show password"><svg/.exec(html);
    assert.ok(control, 'the control inside the field');
    assert.equal(control[1], control[2], 'it controls that input');
  });

  it('counts while the password is short, as the gateway counts, and stops once it is long enough', () => {
    const short = field('blue fox');
    const count = /<span id="([^"]+)" class="field-hint">8 of 10 characters<\/span>/.exec(short);
    assert.ok(count, 'the count');
    assert.match(short, new RegExp(`aria-describedby="[^"]* ${count[1]}"`), 'read with the field');
    assert.equal(field('blue fox jumps').includes('of 10 characters'), false);
  });

});
