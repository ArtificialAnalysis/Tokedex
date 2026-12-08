// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NO_KEY_FILTERS, soloVocabularyViolations, type KeyFilterOffers, type KeyFilters } from '../../../src/user-management/shared.js';
import type { UserView } from '../../../src/user-management/shared-dto.js';
import { KeyFilterControls } from './key-filters.js';

const NONE: KeyFilterOffers = { outsideLimits: false, mine: false, people: false };

function person(id: string, displayName: string): UserView {
  return {
    id,
    email: `${id}@example.test`,
    emailVerified: false,
    displayName,
    status: 'active',
    breakGlass: false,
    via: 'invite',
    createdAt: null,
    assignments: [],
    identities: null,
    lastSignInAt: null,
    lastSignInMethod: null,
    manageable: false,
    signInManageable: false,
    managedBy: null,
  };
}

function controls(options: { readonly offers?: KeyFilterOffers; readonly filters?: Partial<KeyFilters>; readonly people?: readonly UserView[] | null; readonly limits?: string } = {}): string {
  return renderToStaticMarkup(
    <KeyFilterControls
      filters={{ ...NO_KEY_FILTERS, ...options.filters }}
      offers={options.offers ?? NONE}
      people={options.people ?? null}
      limits={options.limits ?? 'policy'}
      lifetimeDays={30}
      onChange={() => undefined}
    />,
  );
}

/** The text of a select's options, in order. */
function options(html: string, label: string): readonly string[] | null {
  const select = new RegExp(`<select[^>]*aria-label="${label}"[^>]*>(.*?)</select>`).exec(html);
  return select === null ? null : [...select[1]!.matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map((match) => match[1]!);
}

describe('the key lists\' filters', () => {
  it('always offers status, unused and expiring, and whose keys only when Mine or people are offered', () => {
    const plain = controls();
    assert.deepEqual(options(plain, 'Status'), ['Live', 'All', 'Revoked', 'Expired']);
    assert.ok(plain.includes('Unused 30 days') && plain.includes('Expiring in 7 days'));
    assert.equal(options(plain, 'Held by'), null);
    assert.deepEqual(options(controls({ offers: { ...NONE, mine: true } }), 'Held by'), ['Anyone&#x27;s', 'Mine']);
    assert.deepEqual(options(controls({ offers: { ...NONE, people: true }, people: [person('usr_dana', 'Dana')] }), 'Held by'), ['Anyone&#x27;s', 'Held by Dana']);
  });

  it('offers Outside only where it is offered, in words a solo install may read', () => {
    assert.equal(controls().includes('Outside the'), false);
    const solo = controls({ offers: { ...NONE, outsideLimits: true }, limits: 'limits' });
    assert.match(solo, /title="Expire later than 30 days from now, or never"/);
    const text = solo.replace(/<[^>]+>/g, ' ');
    assert.ok(text.includes('Outside the limits'));
    assert.deepEqual(soloVocabularyViolations(text), []);
    assert.ok(controls({ offers: { ...NONE, outsideLimits: true } }).includes('Outside the policy'));
  });

  it('keeps a linked person the list does not name, so the filter shows and can be cleared', () => {
    const linked = controls({ offers: { ...NONE, people: true }, people: [person('usr_dana', 'Dana')], filters: { holder: 'usr_ghost' } });
    assert.deepEqual(options(linked, 'Held by'), ['Anyone&#x27;s', 'Held by Dana', 'Held by usr_ghost']);
    assert.deepEqual(options(controls({ offers: { ...NONE, people: true }, people: [person('usr_dana', 'Dana')], filters: { holder: 'usr_dana' } }), 'Held by'), ['Anyone&#x27;s', 'Held by Dana']);
    assert.deepEqual(options(controls({ offers: { ...NONE, mine: true }, filters: { holder: 'usr_ghost' } }), 'Held by'), ['Anyone&#x27;s', 'Mine'], 'not when people are not offered: the list does not send it');
    assert.deepEqual(options(controls({ offers: { ...NONE, mine: true, selfId: 'usr_me' }, filters: { holder: 'usr_me' } }), 'Held by'), ['Anyone&#x27;s', 'Mine', 'Held by you'], 'what the reader holds is theirs to ask');
  });
});
