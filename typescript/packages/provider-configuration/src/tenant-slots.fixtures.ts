import type { SlotReference, TenantSlot } from './tenant-slots.js';

// The tenant slot grammar's shared cases. Every SDK resolves each origin
// template against its slots, reading each reference from `environment`, and
// must render `expected.origin` (and exactly `expected.headers`, none when
// absent) or refuse. Hosts and values are invented.

export interface TenantSlotCase {
  readonly name: string;
  readonly origin: string;
  readonly slots: Readonly<Record<string, TenantSlot>>;
  readonly slotResolverRefs: Readonly<Record<string, SlotReference>>;
  readonly environment: Readonly<Record<string, string>>;
  readonly expected: { readonly origin: string; readonly headers?: Readonly<Record<string, string>> } | { readonly refused: true };
}

const env = (reference: string): SlotReference => ({ kind: 'environment', reference });
const location = (pattern = '^[a-z]+-[a-z]+[0-9]+$'): TenantSlot => ({ kind: 'host-label', pattern });
const project: TenantSlot = { kind: 'path-segment', pattern: '^[a-z][a-z0-9-]{4,28}[a-z0-9]$' };
const LEADING = 'https://{location}-aiplatform.example.com/v1/projects/{project}/locations/{location}';

function leading(name: string, value: string, pattern?: string): TenantSlotCase {
  return {
    name, origin: LEADING,
    slots: { location: location(pattern), project },
    slotResolverRefs: { location: env('FIXTURE_LOCATION'), project: env('FIXTURE_PROJECT') },
    environment: { FIXTURE_LOCATION: value, FIXTURE_PROJECT: 'fixture-project' },
    expected: { refused: true },
  };
}

function one(name: string, origin: string, slot: TenantSlot, value = 'fixture'): TenantSlotCase {
  return {
    name, origin, slots: { resource: slot }, slotResolverRefs: { resource: env('FIXTURE_RESOURCE') },
    environment: { FIXTURE_RESOURCE: value }, expected: { refused: true },
  };
}

const accepted = (entry: TenantSlotCase, origin: string, headers?: Readonly<Record<string, string>>): TenantSlotCase =>
  ({ ...entry, expected: headers === undefined ? { origin } : { origin, headers } });
const label = { kind: 'host-label', pattern: '^[a-z]+$' } as const satisfies TenantSlot;
const anyValue = { kind: 'host-label', pattern: '^.*$' } as const satisfies TenantSlot;

export const TENANT_SLOT_CASES: readonly TenantSlotCase[] = Object.freeze([
  // Whole-label templates keep working.
  accepted(one('whole first label', 'https://{resource}.services.example.com/anthropic', label), 'https://fixture.services.example.com/anthropic'),
  accepted(one('whole inner label', 'https://runtime.{resource}.example.com', label), 'https://runtime.fixture.example.com'),
  // A slot leading the first label, repeated as a whole path segment from the same value.
  accepted(leading('leading first label, repeated in the path', 'north-east1'), 'https://north-east1-aiplatform.example.com/v1/projects/fixture-project/locations/north-east1'),
  accepted({
    name: 'literal location with a project path slot', origin: 'https://aiplatform.example.com/v1/projects/{project}/locations/global',
    slots: { project }, slotResolverRefs: { project: env('FIXTURE_PROJECT') }, environment: { FIXTURE_PROJECT: 'fixture-project' }, expected: { refused: true },
  }, 'https://aiplatform.example.com/v1/projects/fixture-project/locations/global'),
  // The rendered first label is held to 63 octets: 52 + '-aiplatform' is 63, 53 is 64.
  accepted(leading('leading label rendered at 63 octets', 'a'.repeat(52), '^[a-z]+$'), `https://${'a'.repeat(52)}-aiplatform.example.com/v1/projects/fixture-project/locations/${'a'.repeat(52)}`),
  leading('leading label rendered at 64 octets', 'a'.repeat(53), '^[a-z]+$'),
  // Only the first label may be led, and only before a hyphenated literal suffix.
  one('leads an inner label', 'https://api.{resource}-runtime.example.com', label),
  one('trails a label', 'https://runtime-{resource}.example.com', label),
  one('leads without a hyphen', 'https://{resource}runtime.example.com', label),
  one('suffix ends in a hyphen', 'https://{resource}-runtime-.example.com', label),
  one('suffix carries another slot', 'https://{resource}-{resource}.example.com', label),
  one('leads one of the last two labels', 'https://{resource}-runtime.com', label),
  one('fills one of the last two labels', 'https://runtime.{resource}.com', label),
  // A host label slot needs a host placement; a path slot stays in the path.
  one('host label slot only in the path', 'https://runtime.example.com/v1/{resource}', label),
  one('path slot in the host', 'https://{resource}.example.com', { kind: 'path-segment', pattern: '^[a-z]+$' }),
  one('partial path segment', 'https://{resource}.example.com/v1/locations-{resource}', label),
  one('mid path segment', 'https://{resource}.example.com/v1/x{resource}y', label),
  one('slot as the port', 'https://runtime.example.com:{resource}', label),
  // A whole label a slot fills keeps the DNS forms it always took: a valid
  // A-label or an ordinary label with a hyphen pair renders, a malformed
  // A-label is refused. A literal label is not a slot's, and is left as reviewed.
  accepted(one('whole label value with a hyphen pair', 'https://{resource}.services.example.com', anyValue, 'ab--cd'), 'https://ab--cd.services.example.com'),
  // The A-label check is structural (punycode-label.ts), not an IDNA profile:
  // xn--a-ecp is well-formed punycode a WHATWG parser refuses for its content,
  // and it renders here as it did before slots could lead a label.
  ...['xn--bcher-kva', 'xn--fa-hia', 'xn--fiq228c', 'xn--mnchen-3ya', 'xn--4ca', 'xn--80ak6aa92e', 'xn--ls8h', 'xn--zca', 'xn---4ca', 'xn--a-ecp']
    .map((value) => accepted(one(`whole label A-label ${value}`, 'https://{resource}.services.example.com', anyValue, value), `https://${value}.services.example.com`)),
  ...['xn--a', 'xn--', 'xn--zz', 'xn--ab', 'xn--0', 'xn--bcher-kva1', 'xn--a-0']
    .map((value) => one(`whole label malformed A-label ${value}`, 'https://{resource}.services.example.com', anyValue, value)),
  // A label a slot only leads never takes a reserved form, valid A-label or not.
  one('leading value as a valid A-label', 'https://{resource}-runtime.example.com', anyValue, 'xn--bcher-kva'),
  accepted(one('literal label with a hyphen pair', 'https://{resource}.ab--cd.example.com', label), 'https://fixture.ab--cd.example.com'),
  // Hostnames are case-insensitive: a host label value's ASCII letters render
  // in lowercase, before its pattern is checked, wherever the slot repeats.
  accepted(one('uppercase whole label value', 'https://{resource}.services.example.com', label, 'FIXTURE'), 'https://fixture.services.example.com'),
  accepted(leading('uppercase leading value, repeated in the path', 'North-East1'), 'https://north-east1-aiplatform.example.com/v1/projects/fixture-project/locations/north-east1'),
  // A header value keeps its case, beside a host label that folds.
  accepted({
    name: 'header value keeps its case', origin: 'https://{resource}.services.example.com',
    slots: { resource: label, workspace: { kind: 'header', pattern: '^[A-Za-z-]+$', headerName: 'x-fixture-workspace' } },
    slotResolverRefs: { resource: env('FIXTURE_RESOURCE'), workspace: env('FIXTURE_WORKSPACE') },
    environment: { FIXTURE_RESOURCE: 'Fixture', FIXTURE_WORKSPACE: 'Fixture-Workspace' }, expected: { refused: true },
  }, 'https://fixture.services.example.com', { 'x-fixture-workspace': 'Fixture-Workspace' }),
  // A path segment value keeps its case.
  accepted({
    name: 'path segment value keeps its case', origin: 'https://aiplatform.example.com/v1/projects/{project}',
    slots: { project: { kind: 'path-segment', pattern: '^[A-Za-z-]+$' } }, slotResolverRefs: { project: env('FIXTURE_PROJECT') },
    environment: { FIXTURE_PROJECT: 'Fixture-Project' }, expected: { refused: true },
  }, 'https://aiplatform.example.com/v1/projects/Fixture-Project'),
  // Only ASCII letters fold: the Kelvin sign and dotted capital I are not k and i.
  ...['nor\u212ath', '\u0130stanbul']
    .map((value) => one(`non-ASCII capital ${JSON.stringify(value)}`, 'https://{resource}.services.example.com', anyValue, value)),
  // Values outside a DNS label are refused even under a pattern that admits them.
  ...['north.east1', 'north%2eeast1', 'north/east1', 'user@north', 'north:443', '-north', 'north-', 'xn--a', 'ab--cd']
    .map((value) => one(`value ${JSON.stringify(value)}`, 'https://{resource}-runtime.example.com/v1/{resource}', anyValue, value)),
]);
