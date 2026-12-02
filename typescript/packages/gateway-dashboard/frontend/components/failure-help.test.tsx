// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { REFUSAL_GUIDE, providerFailureGuide } from '../../src/failure-guide.js';
import { WhatToDo, fixReaderOf } from './failure-help.js';
import type { UserManagementValue } from './user-management/features.js';

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

const user = { kind: 'user' } as UserManagementValue['principal'];
const master = { kind: 'master' } as UserManagementValue['principal'];
const me = {} as NonNullable<UserManagementValue['me']>;

test('without user management, or for the master key, every fix page opens; otherwise the reader\'s permissions decide once read', () => {
  const off = fixReaderOf(null)!;
  assert.equal(off.userManagement, false);
  assert.equal(off.can('credentials.read'), true);
  // The master key holds everything, as the sidebar has it, before its permissions are read.
  const masterKey = fixReaderOf({ principal: master, me: null, can: () => false, canInstallWide: () => false })!;
  assert.equal(masterKey.can('credentials.read'), true);
  const on = fixReaderOf({ principal: user, me, can: (permission) => permission === 'pricing.read', canInstallWide: () => false })!;
  assert.equal(on.userManagement, true);
  assert.equal(on.can('pricing.read'), true);
  assert.equal(on.can('credentials.read'), false);
  assert.equal(on.canInstallWide('pricing.read'), false);
  assert.equal(fixReaderOf({ principal: user, me: null, can: () => false, canInstallWide: () => false }), null);
});

test('while the reader\'s permissions are unread, no page is offered or asked about', () => {
  const html = renderToStaticMarkup(<WhatToDo guide={REFUSAL_GUIDE.not_found} reader={null} fixKey={null} />);
  assert.match(text(html), /^What to do The gateway has no route or resource at this path.*Errors guide/);
  assert.doesNotMatch(html, /class="btn|Ask an administrator/);
});



test('a failure with nothing to open in the dashboard still links the guide', () => {
  const html = renderToStaticMarkup(<WhatToDo guide={providerFailureGuide({ httpStatus: 503 })!} reader={fixReaderOf(null)} fixKey={null} />);
  assert.equal(text(html), 'What to do The provider failed on its side. This is usually brief, and a retry often works. Errors guide (opens in a new tab)');
});
