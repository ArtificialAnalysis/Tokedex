import { canonicalJson, type JsonValue } from './canonical-json.js';
import { structuralALabel } from './punycode-label.js';
import type { CompiledDeployment } from './schemas.js';

export interface TenantSlot {
  readonly kind: 'host-label' | 'path-segment' | 'header';
  /** Checked on the value; a host-label value is checked, and rendered, as its canonical ASCII-lowercase form. */
  readonly pattern: string;
  readonly headerName?: string | undefined;
}

export interface SlotReference {
  readonly kind: 'environment';
  readonly reference: string;
}

export interface TenantEndpoint {
  readonly origin: string;
  readonly headers: Readonly<Record<string, string>>;
}

const token = /\{([a-z][a-z0-9-]*)\}/gu;
const referenceName = /^[A-Z][A-Z0-9_]{2,127}$/u;
const forbiddenHeader = /^(?:authorization|proxy-.*|sec-.*|host|connection|content-.*|transfer-encoding|trailer|te|upgrade|expect|cookie|set-cookie|accept-encoding|api-key|x-api-key|x-goog-api-key|ocp-apim-subscription-key|user-agent|x-forwarded-host|anthropic-version|anthropic-beta)$/iu;

function fail(): never { throw new Error('Invalid reviewed tenant endpoint binding'); }

function templateUrl(origin: string, hasSlots: boolean): URL {
  const rendered = origin.replace(token, 'slot');
  if (/[{}]/u.test(rendered)) fail();
  let url: URL;
  try { url = new URL(rendered); } catch { fail(); }
  if (hasSlots && url.protocol !== 'https:') fail();
  const canonical = `${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname}`;
  if (rendered !== canonical || [url.username, url.password, url.search, url.hash].some(Boolean) || url.pathname.includes('//')) fail();
  return url;
}

function assertSlotPattern(name: string, slot: TenantSlot): void {
  if (!/^[a-z][a-z0-9-]*$/u.test(name) || !slot.pattern.startsWith('^') || !slot.pattern.endsWith('$') || slot.pattern.length > 512) fail();
  try { new RegExp(slot.pattern, 'u'); } catch { fail(); }
}

function assertHeaderSlot(slot: TenantSlot, occurrences: number, headers: Set<string>): void {
  const header = slot.headerName;
  if (occurrences !== 0 || header === undefined || !/^[a-z][a-z0-9-]*$/u.test(header) || forbiddenHeader.test(header) || headers.has(header)) fail();
  headers.add(header);
}

const labelSuffix = /^-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;

// A label a slot renders stays within 63 octets. A whole label a slot fills
// keeps the forms it always took, so an 'xn--' label must be a structurally
// valid A-label (see punycode-label.ts; not an IDNA profile). A label a slot
// only leads never takes a reserved form ('--' third and fourth).
function slotRenderedLabel(template: string, label: string): boolean {
  if (label.length > 63) return false;
  if (!/^\{[a-z][a-z0-9-]*\}$/u.test(template)) return label.slice(2, 4) !== '--';
  return !label.startsWith('xn--') || structuralALabel(label);
}
function leadsFirstLabel(label: string, marker: string): boolean {
  return label.startsWith(marker) && labelSuffix.test(label.slice(marker.length));
}

function assertUrlSlot(name: string, slot: TenantSlot, origin: string, url: URL, occurrences: number): void {
  if (slot.headerName !== undefined || occurrences === 0) fail();
  const authorityEnd = origin.indexOf('/', origin.indexOf('://') + 3);
  const authority = origin.slice(origin.indexOf('://') + 3, authorityEnd < 0 ? undefined : authorityEnd);
  const path = authorityEnd < 0 ? '' : origin.slice(authorityEnd);
  const marker = `{${name}}`;
  const segments = path.split('/').filter((part) => part === marker).length;
  if (slot.kind === 'host-label') {
    // A host label slot fills whole labels, or leads the first label before a
    // literal suffix (`{location}-aiplatform`); it may also repeat as whole
    // path segments, rendered from the same value.
    const labels = authority.split('.');
    const placed = labels.filter((part) => part === marker).length + (leadsFirstLabel(labels[0]!, marker) ? 1 : 0);
    if (placed === 0 || placed + segments !== occurrences) fail();
  } else if (segments !== occurrences) fail();
  // The last two DNS labels stay fixed; this is not a public-suffix check.
  if (slot.kind === 'host-label' && (!authority.endsWith(`.${url.hostname.split('.').slice(-2).join('.')}`) || authority.split('.').slice(-2).some((part) => part.includes('{')))) fail();
}

/** Validate structure independently of value patterns: even ^.*$ cannot widen a slot's placement. */
export function assertTenantEndpointTemplate(origin: string, slots: Readonly<Record<string, TenantSlot>> = {}): void {
  const names = Object.keys(slots);
  const occurrences = [...origin.matchAll(token)];
  const url = templateUrl(origin, names.length > 0);
  const headers = new Set<string>();
  for (const name of names) {
    const slot = slots[name]!;
    assertSlotPattern(name, slot);
    const refs = occurrences.filter((entry) => entry[1] === name).length;
    if (slot.kind === 'header') assertHeaderSlot(slot, refs, headers);
    else assertUrlSlot(name, slot, origin, url, refs);
  }
  if (occurrences.some((entry) => !Object.hasOwn(slots, entry[1]!))) fail();
}

export function assertTenantSlotReferences(slots: Readonly<Record<string, TenantSlot>> = {}, references: Readonly<Record<string, SlotReference>> = {}): void {
  if (Object.keys(slots).length !== Object.keys(references).length) fail();
  for (const name of Object.keys(slots)) {
    const ref = references[name];
    if (ref?.kind !== 'environment' || !referenceName.test(ref.reference) || (ref.reference.startsWith('AA_ROUTER_') || ref.reference.startsWith('TOKEDEX_'))) fail();
  }
}

// Hostnames are case-insensitive, so a host label value renders in lowercase
// (an account pasted as ABCDEFG-XY12345 reaches abcdefg-xy12345). Only ASCII
// letters are folded: Unicode case mapping would turn the Kelvin sign into k.
const asciiLower = (value: string) => value.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());

export function normalizeTenantSlotValue(slot: TenantSlot, value: string | undefined): string {
  // Bounded before any work on it; then folded, then checked.
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) throw new Error('Invalid tenant endpoint slot');
  if (slot.kind === 'host-label') value = asciiLower(value);
  if (!new RegExp(`^(?:${slot.pattern})$`, 'u').test(value)) throw new Error('Invalid tenant endpoint slot');
  const safePatterns = {
    'host-label': /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u,
    'path-segment': /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/u,
    header: /^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/u,
  };
  if (!safePatterns[slot.kind].test(value)) throw new Error('Invalid tenant endpoint slot');
  return value;
}

// Invented values for offline fixtures, tried in order: a slot takes the first
// its own grammar admits (a resource or account name, an AWS-style region, a
// hex account id, a Google Cloud-style location). Never a real tenant.
const PLACEHOLDER_SLOT_VALUES: readonly string[] = Object.freeze(['fixture-tenant', 'us-west-2', '0123456789abcdef0123456789abcdef', 'fixture-region1']);

/** The invented offline value a slot's own grammar admits. */
export function placeholderSlotValue(slot: TenantSlot): string {
  for (const value of PLACEHOLDER_SLOT_VALUES) {
    try { return normalizeTenantSlotValue(slot, value); } catch { /* try the next */ }
  }
  throw new Error('No placeholder satisfies the slot grammar');
}

/** A resolver giving each of a deployment's slots its placeholder value, for offline fixtures. */
export function placeholderSlotResolver(
  slots: Readonly<Record<string, TenantSlot>> = {},
  references: Readonly<Record<string, SlotReference>> = {},
): (reference: SlotReference) => string | undefined {
  const values = new Map(Object.entries(slots).flatMap(([name, slot]) => {
    const reference = references[name];
    return reference === undefined ? [] : [[reference.reference, placeholderSlotValue(slot)] as const];
  }));
  return (reference) => values.get(reference.reference);
}

/** Values and resolver errors deliberately never become diagnostics or portable authority. */
export function resolveTenantEndpoint(
  origin: string,
  slots: Readonly<Record<string, TenantSlot>> = {},
  references: Readonly<Record<string, SlotReference>> = {},
  resolve?: (reference: SlotReference) => string | undefined,
): TenantEndpoint {
  assertTenantEndpointTemplate(origin, slots);
  assertTenantSlotReferences(slots, references);
  const values = new Map<string, string>();
  const headers: Record<string, string> = {};
  for (const [name, slot] of Object.entries(slots)) {
    let value: string;
    try { value = normalizeTenantSlotValue(slot, resolve?.(references[name]!)); }
    catch { throw new Error(`Invalid tenant endpoint slot "${name}"`); }
    values.set(name, value);
    if (slot.kind === 'header') headers[slot.headerName!] = value;
  }
  const render = (template: string) => template.replace(token, (_, name: string) => values.get(name)!);
  // Every label a slot renders is checked as text, never by reparsing the URL,
  // so no parser error can carry a value.
  const authority = origin.slice(origin.indexOf('://') + 3).split('/')[0]!;
  if (authority.split('.').some((label) => label.includes('{') && !slotRenderedLabel(label, render(label)))) throw new Error('Invalid tenant endpoint slot');
  return Object.freeze({ origin: render(origin), headers: Object.freeze(headers) });
}

function assertAccountSlotOwnership(known: Record<string, string>, references: Readonly<Record<string, SlotReference>>, credentialNames: ReadonlySet<string>): void {
  for (const [name, reference] of Object.entries(references)) {
    const binding = canonicalJson({ ...reference });
    if (Object.hasOwn(known, name) && known[name] !== binding) throw new Error('Compiled ProviderTenant slot ownership disagrees');
    if (credentialNames.has(reference.reference)) throw new Error('Tenant slots must not read credential references');
    known[name] = binding;
  }
}

/** One API owns its template; one account owns its references across deployments. */
export function assertCompiledTenantSlots(deployments: readonly CompiledDeployment[]): void {
  const apiBindings = new Map<string, string>();
  const accountBindings = new Map<string, { providerId: string; credential: string; slots: Record<string, string> }>();
  const credentialNames = new Set(deployments.map((deployment) => deployment.credentialResolverRef.reference));
  const templated = deployments.filter((deployment) => deployment.slots !== undefined);
  const apiIds = new Set(templated.map((deployment) => deployment.providerApiId));
  const accountIds = new Set(templated.map((deployment) => deployment.providerTenantId));
  for (const deployment of deployments) {
    if (!apiIds.has(deployment.providerApiId) && !accountIds.has(deployment.providerTenantId)) continue;
    const apiBinding = canonicalJson({ origin: deployment.providerApiOrigin, slots: deployment.slots ?? null, adapter: deployment.adapterManifestRef, provider: deployment.providerId } as unknown as JsonValue);
    if (apiBindings.has(deployment.providerApiId) && apiBindings.get(deployment.providerApiId) !== apiBinding) throw new Error('Compiled ProviderAPI endpoint definitions disagree');
    apiBindings.set(deployment.providerApiId, apiBinding);
    const credential = canonicalJson(deployment.credentialResolverRef);
    const account = accountBindings.get(deployment.providerTenantId) ?? { providerId: deployment.providerId, credential, slots: {} };
    if (account.providerId !== deployment.providerId || account.credential !== credential) throw new Error('Compiled ProviderTenant credential ownership disagrees');
    assertAccountSlotOwnership(account.slots, deployment.slotResolverRefs ?? {}, credentialNames);
    accountBindings.set(deployment.providerTenantId, account);
  }
}
