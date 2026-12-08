import { isDeepStrictEqual } from 'node:util';
import { CATALOGUE_REQUEST_HANDLING_ONLY as REQUEST_HANDLING_ONLY, type CatalogueModelChange } from '@tokedex/gateway-dashboard/client';
import type { CompiledDeployment, CompiledDeploymentGroup, CompiledModelGroup } from '@tokedex/provider-configuration';
import type { ModelMetadataArtifact } from '@tokedex/provider-configuration/model-metadata';

type Endpoint = ModelMetadataArtifact['endpoints'][number];
type Prices = Endpoint['prices'];
type ScheduleEntry = Endpoint['schedule'][number];
/** A schedule entry without its citations: the instant its card took effect (null when unknown), the card and any off-peak card. */
interface Scheduled { readonly startsAt: string | null; readonly prices: Prices; readonly offPeak?: Omit<NonNullable<ScheduleEntry['offPeak']>, 'source'> }
/** An endpoint's card at the artifact's ranking date, and its schedule without the citations. */
interface Priced { readonly prices: Prices; readonly schedule: readonly Scheduled[] }

/** One side of an upgrade, read from its compiled configuration and its sealed price card per endpoint. */
export interface CatalogueServingSide {
  readonly deployments: readonly Pick<CompiledDeployment, 'deploymentId' | 'providerId' | 'endpointId' | 'upstreamModelId' | 'limits'>[];
  readonly deploymentGroups: readonly Pick<CompiledDeploymentGroup, 'groupId' | 'deploymentIds' | 'capabilities'>[];
  readonly modelGroups?: readonly (Pick<CompiledModelGroup, 'modelGroupId' | 'providers'> & { readonly clientDialects: readonly Pick<CompiledModelGroup['clientDialects'][number], 'clientDialectId' | 'candidates' | 'capabilities' | 'contextWindowTokens'>[] })[];
  readonly prices: ReadonlyMap<string, Priced>;
}

/** A served public address, as the upgrade review lists it, with whether it answers and is listed there. */
interface Row { readonly groupId: string; readonly publicModelId: string; readonly clientDialectId: string; readonly enabled?: boolean; readonly listed?: boolean }

export function catalogueServingSide(compiled: Omit<CatalogueServingSide, 'prices' | 'modelGroups'> & { readonly modelGroups?: CatalogueServingSide['modelGroups'] | undefined }, metadata: ModelMetadataArtifact | undefined): CatalogueServingSide {
  return { deployments: compiled.deployments, deploymentGroups: compiled.deploymentGroups, ...(compiled.modelGroups === undefined ? {} : { modelGroups: compiled.modelGroups }),
    prices: new Map((metadata?.endpoints ?? []).map((endpoint) => [endpoint.endpointId,
      { prices: endpoint.prices, schedule: endpoint.schedule.map(({ start, prices, offPeak }): Scheduled => ({ startsAt: start.kind === 'unknown' ? null : start.at, prices,
        ...(offPeak === undefined ? {} : { offPeak: { prices: offPeak.prices, windows: offPeak.windows, dates: offPeak.dates } }) })) }])) };
}

const UNCOMPARED = 'hosts, prices and limits could not be compared';
const UNIT = 'USD per million tokens';
const RATES = [['input', 'input', 'none'], ['output', 'output', 'none'], ['cachedInput', 'cached input', 'billed as input'],
  ['cacheWrite', 'cache write', 'billed as input'], ['cacheWriteLong', 'long cache write', 'billed as cache write']] as const;

interface HostEndpoint { readonly endpointId: string; readonly upstreamModelId: string; readonly priced: Priced | undefined }

/** What serves one address on one side: its hosts with their endpoints, its limits and its capabilities. */
function serving(side: CatalogueServingSide, row: Row) {
  const groups = new Map(side.deploymentGroups.map((group) => [group.groupId, group]));
  const router = side.modelGroups?.find(({ modelGroupId }) => modelGroupId === row.groupId);
  const dialect = router?.clientDialects.find(({ clientDialectId }) => clientDialectId === row.clientDialectId);
  const group = groups.get(row.groupId);
  if (dialect === undefined && group === undefined) return undefined;
  const deploymentIds = new Set(group?.deploymentIds ?? dialect!.candidates.flatMap(({ groupId }) => groups.get(groupId)?.deploymentIds ?? []));
  // A router that names its providers reaches only their deployments.
  const deployments = side.deployments.filter(({ deploymentId, providerId }) => deploymentIds.has(deploymentId)
    && (router?.providers === undefined || router.providers.includes(providerId)));
  // A Group admits a request any member fits, so it shows its largest limits.
  const largest = (values: readonly (number | undefined)[]) => values.length === 0 || values.some((value) => value === undefined) ? undefined : Math.max(...(values as number[]));
  const hosts = new Map<string, HostEndpoint[]>();
  for (const { providerId, endpointId, upstreamModelId } of deployments) {
    const endpoints = hosts.get(providerId) ?? [];
    if (!endpoints.some((endpoint) => endpoint.endpointId === endpointId)) endpoints.push({ endpointId, upstreamModelId, priced: side.prices.get(endpointId) });
    hosts.set(providerId, endpoints);
  }
  return {
    hosts,
    capabilities: new Set(group?.capabilities ?? dialect!.capabilities),
    contextWindowTokens: dialect?.contextWindowTokens ?? largest(deployments.map(({ limits }) => limits.contextWindowTokens)),
    maxOutputTokens: largest(deployments.map(({ limits }) => limits.maxOutputTokens)),
  };
}
type Serving = NonNullable<ReturnType<typeof serving>>;

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const card = (prices: Prices) => `${RATES.flatMap(([key, label]) => prices[key] === null ? [] : [`${label} ${prices[key]}`]).join(', ')} ${UNIT}`;
const rateChanges = (a: Prices, b: Prices) => RATES.filter(([key]) => a[key] !== b[key]).map(([key, name, none]) => `${name} ${a[key] ?? none} → ${b[key] ?? none}`);

/**
 * A host's schedule entries, paired by start, in words: an entry added, withdrawn or edited reads as one change.
 * The current card's own change is the price line's, so an entry holding the current card on both sides adds nothing to it.
 */
function scheduleChanges(label: string, a: Priced, b: Priced): string[] {
  const starts = [...new Set([...a.schedule, ...b.schedule].map(({ startsAt }) => startsAt))]
    .sort((x, y) => x === null ? -1 : y === null ? 1 : compare(x, y));
  return starts.flatMap((startsAt) => {
    const was = a.schedule.find((entry) => entry.startsAt === startsAt);
    const now = b.schedule.find((entry) => entry.startsAt === startsAt);
    const from = startsAt === null ? 'before any dated change' : `from ${startsAt.slice(0, 10)}`;
    if (now === undefined) return [`${label} price ${from} no longer scheduled`];
    const lines: string[] = [];
    if (was === undefined) {
      if (!isDeepStrictEqual(now.prices, b.prices)) lines.push(`${label} price ${from}: ${card(now.prices)}`);
    } else if (!isDeepStrictEqual(was.prices, now.prices) && !(isDeepStrictEqual(was.prices, a.prices) && isDeepStrictEqual(now.prices, b.prices))) {
      const rates = rateChanges(was.prices, now.prices);
      lines.push(rates.length > 0 ? `${label} price ${from} (${UNIT}): ${rates.join(', ')}` : `${label} long-context or tool prices ${from} changed`);
    }
    const [before, after] = [was?.offPeak, now.offPeak];
    if (before === undefined && after !== undefined) lines.push(`${label} off-peak price ${from}: ${card(after.prices)}`);
    if (before !== undefined && after === undefined) lines.push(`${label} off-peak price ${from} withdrawn`);
    if (before !== undefined && after !== undefined) {
      const rates = rateChanges(before.prices, after.prices);
      if (rates.length > 0) lines.push(`${label} off-peak price ${from} (${UNIT}): ${rates.join(', ')}`);
      if (!isDeepStrictEqual([before.windows, before.dates], [after.windows, after.dates])) lines.push(`${label} off-peak hours or dates ${from} changed`);
    }
    return lines;
  });
}
const otherPrices = (prices: Prices) => ({ tiers: prices.tiers, toolCalls: prices.toolCalls });
const sorted = (values: Iterable<string>) => [...values].sort();

/** A host's endpoints in words: its one card, or each upstream model's card when it has several. */
function hostCards(endpoints: readonly HostEndpoint[]): string {
  const priced = endpoints.filter((endpoint) => endpoint.priced !== undefined);
  if (priced.length === 0) return '';
  if (endpoints.length === 1) return ` (${card(priced[0]!.priced!.prices)})`;
  // No colon after an upstream id: the admin CLI's output mask may read "<id>: …" as a credential.
  return ` (${priced.map(({ upstreamModelId, priced: entry }) => `${upstreamModelId} at ${card(entry!.prices)}`).join(' / ')})`;
}

/** The price lines of one host on both sides, endpoint by endpoint. */
function priceChanges(host: string, before: readonly HostEndpoint[], after: readonly HostEndpoint[]): string[] {
  const endpointIds = sorted(new Set([...before, ...after].map(({ endpointId }) => endpointId)));
  return endpointIds.flatMap((endpointId) => {
    const was = before.find((endpoint) => endpoint.endpointId === endpointId);
    const now = after.find((endpoint) => endpoint.endpointId === endpointId);
    const label = endpointIds.length > 1 ? `${host} ${(now ?? was)!.upstreamModelId}` : host;
    const [a, b] = [was?.priced, now?.priced];
    if (isDeepStrictEqual(a, b)) return [];
    if (a === undefined) return [`${label} price now listed: ${card(b!.prices)}`];
    if (b === undefined) return [`${label} price no longer listed (was ${card(a.prices)})`];
    const rates = rateChanges(a.prices, b.prices);
    const others = !isDeepStrictEqual(otherPrices(a.prices), otherPrices(b.prices));
    const lines = [
      // Never "tokens: …": the admin CLI's output mask reads that as a credential and withholds the whole check message.
      ...(rates.length > 0 ? [`${label} price (${UNIT}): ${rates.join(', ')}${others ? '; long-context or tool prices also changed' : ''}`]
        : others ? [`${label} long-context or tool prices changed`] : []),
      ...scheduleChanges(label, a, b),
    ];
    return lines.length > 0 ? lines : [`${label} price schedule changed`];
  });
}

function limitChange(label: string, was: number | undefined, now: number | undefined): string[] {
  if (was === now) return [];
  if (now === undefined) return [`${label} no longer stated (was ${was} tokens)`];
  if (was === undefined) return [`${label} now stated: ${now} tokens`];
  return [`${label} ${was} → ${now} tokens`];
}

function changeDetails(rows: readonly [Row, Row], before: Serving, after: Serving): string[] {
  const details: string[] = [];
  const [was, now] = rows;
  if (was.enabled !== false && now.enabled === false) details.push('turned off: requests for it are refused');
  if (was.enabled === false && now.enabled !== false) details.push('turned back on');
  if (was.listed !== false && now.listed === false) details.push('no longer listed in model lists');
  if (was.listed === false && now.listed !== false) details.push('now listed in model lists');
  for (const host of sorted([...after.hosts.keys()].filter((host) => !before.hosts.has(host)))) details.push(`now also served by ${host}${hostCards(after.hosts.get(host)!)}`);
  for (const host of sorted([...before.hosts.keys()].filter((host) => !after.hosts.has(host)))) details.push(`no longer served by ${host}`);
  for (const host of sorted([...before.hosts.keys()].filter((host) => after.hosts.has(host)))) details.push(...priceChanges(host, before.hosts.get(host)!, after.hosts.get(host)!));
  details.push(...limitChange('context window', before.contextWindowTokens, after.contextWindowTokens));
  details.push(...limitChange('maximum output', before.maxOutputTokens, after.maxOutputTokens));
  const gained = sorted([...after.capabilities].filter((capability) => !before.capabilities.has(capability)));
  const lost = sorted([...before.capabilities].filter((capability) => !after.capabilities.has(capability)));
  if (gained.length > 0) details.push(`gains ${gained.join(', ')}`);
  if (lost.length > 0) details.push(`loses ${lost.join(', ')}`);
  return details;
}

/** An added model in words: each host with its prices, and its limits. */
function servedBy(now: Serving | undefined): string[] {
  if (now === undefined || now.hosts.size === 0) return [];
  return [
    `served by ${sorted(now.hosts.keys()).map((host) => `${host}${hostCards(now.hosts.get(host)!)}`).join(', ')}`,
    ...(now.contextWindowTokens === undefined ? [] : [`context window ${now.contextWindowTokens} tokens`]),
    ...(now.maxOutputTokens === undefined ? [] : [`maximum output ${now.maxOutputTokens} tokens`]),
  ];
}

/**
 * What an upgrade changes for each public model, read from the two compiled catalogues and their price cards:
 * whether it answers, hosts, prices with their unit, limits and capabilities. `unchanged` are the addresses the
 * review does not list as changed; one gets a line only when a compared fact moved, such as a price. Deterministic,
 * and outside the digested review, so wording can change without changing an approval.
 */
export function describeCatalogueChange(before: CatalogueServingSide, after: CatalogueServingSide, rows: {
  readonly added: readonly Row[]; readonly removed: readonly Row[];
  readonly changed: readonly { readonly before: Row; readonly after: Row }[];
  readonly unchanged?: readonly { readonly before: Row; readonly after: Row }[];
}): readonly CatalogueModelChange[] {
  // A model still served on another protocol changed; it was not added or removed.
  const servedAfter = new Set([...rows.added, ...rows.changed.map(({ after: row }) => row), ...(rows.unchanged ?? []).map(({ after: row }) => row)].map(({ publicModelId }) => publicModelId));
  const servedBefore = new Set([...rows.removed, ...rows.changed.map(({ before: row }) => row), ...(rows.unchanged ?? []).map(({ before: row }) => row)].map(({ publicModelId }) => publicModelId));
  const compared = (pair: { readonly before: Row; readonly after: Row }) => {
    const sides = [serving(before, pair.before), serving(after, pair.after)] as const;
    return sides[0] === undefined || sides[1] === undefined ? undefined : changeDetails([pair.before, pair.after], sides[0], sides[1]);
  };
  const entries: { readonly publicModelId: string; readonly clientDialectId: string; readonly change: CatalogueModelChange['change']; readonly details: readonly string[] }[] = [
    ...rows.added.map((row) => servedBefore.has(row.publicModelId)
      ? { ...row, change: 'changed' as const, details: ['now served on this protocol'] }
      : { ...row, change: 'added' as const, details: servedBy(serving(after, row)) }),
    ...rows.removed.map((row) => servedAfter.has(row.publicModelId)
      ? { ...row, change: 'changed' as const, details: ['no longer served on this protocol'] }
      : { ...row, change: 'removed' as const, details: [] }),
    ...rows.changed.map((pair) => {
      const details = compared(pair);
      return { ...pair.after, change: 'changed' as const, details: details === undefined ? [UNCOMPARED] : details.length > 0 ? details : [REQUEST_HANDLING_ONLY] };
    }),
    ...(rows.unchanged ?? []).flatMap((pair) => {
      const details = compared(pair);
      return details === undefined || details.length === 0 ? [] : [{ ...pair.after, change: 'changed' as const, details }];
    }),
  ];
  // One entry per model and change, listing every protocol it applies to the same way.
  const merged = new Map<string, CatalogueModelChange>();
  for (const entry of entries) {
    const key = JSON.stringify([entry.publicModelId, entry.change, entry.details]);
    const existing = merged.get(key);
    merged.set(key, { publicModelId: entry.publicModelId, change: entry.change, details: entry.details,
      clientDialectIds: sorted(new Set([...existing?.clientDialectIds ?? [], entry.clientDialectId])) });
  }
  // What a reader acts on first: removals, additions, then changes with details; changes nothing here explains, last.
  const rank = ({ change, details }: CatalogueModelChange) => change === 'removed' ? 0 : change === 'added' ? 1
    : details[0] === UNCOMPARED ? 3 : details[0] === REQUEST_HANDLING_ONLY ? 4 : 2;
  return [...merged.values()].sort((a, b) => rank(a) - rank(b) || compare(a.publicModelId, b.publicModelId)
    || compare(a.clientDialectIds.join(), b.clientDialectIds.join()));
}
