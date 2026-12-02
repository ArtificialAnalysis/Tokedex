// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */

// The key lists' hygiene filters: status, unused, expiring, outside a
// workspace's policy, and whose. Props only: the page decides what it offers
// (src/user-management/shared.ts and workspaces.ts) and where the filters live.

import { heldByOffered, type KeyFilterOffers, type KeyFilters } from '../../../src/user-management/shared.js';
import type { UserView } from '../../../src/user-management/shared-dto.js';

const STATUS_CHOICES: readonly (readonly [KeyFilters['status'], string])[] = [
  ['', 'Live'],
  ['all', 'All'],
  ['revoked', 'Revoked'],
  ['expired', 'Expired'],
];

export function KeyFilterControls({
  filters,
  offers,
  people,
  limits,
  lifetimeDays,
  onChange,
}: {
  filters: KeyFilters;
  offers: KeyFilterOffers;
  /** The people Held by offers, or null when it offers none. */
  people: readonly UserView[] | null;
  /** The page's word for a workspace's rules: "limits" when solo, "policy" otherwise. */
  limits: string;
  /** The workspace's longest key life, for the Outside hint. */
  lifetimeDays: number | null;
  onChange: (next: KeyFilters) => void;
}) {
  const set = (change: Partial<KeyFilters>) => onChange({ ...filters, ...change });
  const holder = filters.holder;
  // A linked person the list of people does not name stays shown, so the filter can be seen and cleared.
  const unnamed = holder !== '' && holder !== 'self' && heldByOffered(holder, offers) && !(people ?? []).some((person) => person.id === holder);
  return (
    <span className="row">
      <select className="input input-narrow" aria-label="Status" value={filters.status} onChange={(event) => set({ status: STATUS_CHOICES.find(([value]) => value === event.target.value)?.[0] ?? '' })}>
        {STATUS_CHOICES.map(([value, label]) => (
          <option key={label} value={value}>
            {label}
          </option>
        ))}
      </select>
      <label className="choice">
        <input type="checkbox" checked={filters.idle} onChange={(event) => set({ idle: event.target.checked })} />
        Unused 30 days
      </label>
      <label className="choice">
        <input type="checkbox" checked={filters.expiring} onChange={(event) => set({ expiring: event.target.checked })} />
        Expiring in 7 days
      </label>
      {offers.outsideLimits && (
        <label className="choice" title={`Expire later than ${lifetimeDays} days from now, or never`}>
          <input type="checkbox" checked={filters.outsideLimits} onChange={(event) => set({ outsideLimits: event.target.checked })} />
          Outside the {limits}
        </label>
      )}
      {(offers.mine || people !== null || unnamed) && (
        <select className="input input-narrow" aria-label="Held by" title="Whose sign-in the key's secret was shown to" value={holder} onChange={(event) => set({ holder: event.target.value })}>
          <option value="">Anyone's</option>
          {offers.mine && <option value="self">Mine</option>}
          {people?.map((person) => (
            <option key={person.id} value={person.id}>
              Held by {person.displayName}
            </option>
          ))}
          {unnamed && <option value={holder}>{holder === offers.selfId ? 'Held by you' : `Held by ${holder}`}</option>}
        </select>
      )}
    </span>
  );
}
