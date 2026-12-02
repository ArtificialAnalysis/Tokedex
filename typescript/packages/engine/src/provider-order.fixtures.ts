// The shared cases for naming providers in a request, exported to
// `conformance/vectors/provider-routing/` and run by every engine.
//
// - PROVIDER_ID_LIST_CASES: the grammar the pin header (`x-tokedex-provider`)
//   and the order header (`x-tokedex-provider-order`) share, and the typed SDK
//   options that carry either as a list.
// - PROVIDER_ORDER_CASES: how a caller's order, a pin and a pinned
//   continuation turn one DeploymentGroup's base member order into the
//   deployments a call tries.
//
// Expected values are written by hand from spec/failover.md, never computed
// from an implementation. Provider and deployment ids are invented.

export const PROVIDER_PIN_HEADER_NAME = 'x-tokedex-provider';
export const PROVIDER_ORDER_HEADER_NAME = 'x-tokedex-provider-order';

/** The request headers whose values follow the provider id list grammar. */
export const PROVIDER_ID_LIST_HEADERS = Object.freeze([PROVIDER_PIN_HEADER_NAME, PROVIDER_ORDER_HEADER_NAME] as const);
export type ProviderIdListHeader = (typeof PROVIDER_ID_LIST_HEADERS)[number];

/** One provider id list: a header value, or the list an SDK option carries. */
export interface ProviderIdListCase {
  readonly name: string;
  readonly input: { readonly header: string } | { readonly list: readonly unknown[] };
  /**
   * The headers this case binds, with the SDK options that carry them. Absent
   * means both. A case limited to the order header is one where the pin keeps
   * the behaviour it had before the order header existed.
   */
  readonly headers?: readonly ProviderIdListHeader[];
  /** The ids in first-seen order, or a refusal (`400 invalid_request` naming the header that carried it). */
  readonly expected: { readonly ids: readonly string[] } | { readonly refused: true };
}

const header = (name: string, value: string, ids?: readonly string[]): ProviderIdListCase =>
  ({ name, input: { header: value }, expected: ids === undefined ? { refused: true } : { ids } });
const list = (name: string, value: readonly unknown[], ids?: readonly string[]): ProviderIdListCase =>
  ({ name, input: { list: value }, expected: ids === undefined ? { refused: true } : { ids } });
const orderOnly = (entry: ProviderIdListCase): ProviderIdListCase => ({ ...entry, headers: [PROVIDER_ORDER_HEADER_NAME] });

const numbered = (count: number): string[] => Array.from({ length: count }, (_, index) => `p${index + 1}`);
const repeated = (count: number): string => Array.from({ length: count }, () => 'alpha').join(',');

export const PROVIDER_ID_LIST_CASES: readonly ProviderIdListCase[] = Object.freeze([
  // Accepted.
  header('one provider id', 'alpha', ['alpha']),
  header('ids keep the order they are written in', 'gamma,alpha,beta', ['gamma', 'alpha', 'beta']),
  header('spaces and tabs around each id are trimmed', ' alpha ,\tbeta\t', ['alpha', 'beta']),
  header('a repeated id keeps its first position', 'beta, alpha, beta', ['beta', 'alpha']),
  header('digits and single inner dashes are id characters', 'alpha-2, b2-c3', ['alpha-2', 'b2-c3']),
  header('an id of 128 characters', 'a'.repeat(128), ['a'.repeat(128)]),
  header('64 ids', numbered(64).join(', '), numbered(64)),
  header('64 ids that repeat one id', repeated(64), ['alpha']),
  list('a list of ids keeps its order', ['beta', 'alpha'], ['beta', 'alpha']),
  list('a list repeating an id keeps its first position', ['alpha', 'beta', 'alpha'], ['alpha', 'beta']),

  // Refused: a present value is never ignored.
  header('a blank header', ''),
  header('a header of only spaces', '   '),
  header('an empty element', 'alpha,,beta'),
  header('a trailing comma', 'alpha,'),
  header('a leading comma', ',alpha'),
  header('a semicolon is no separator', 'alpha;beta'),
  header('an uppercase letter', 'Alpha'),
  header('a space inside an id', 'alpha beta'),
  header('a leading digit', '1alpha'),
  header('a trailing dash', 'alpha-'),
  header('a doubled dash', 'alpha--beta'),
  header('an underscore', 'alpha_beta'),
  header('a dot', 'alpha.beta'),
  header('an id of 129 characters', 'a'.repeat(129)),
  header('65 ids', numbered(65).join(', ')),
  // The limit counts ids as written, before repeats collapse.
  header('65 ids that repeat one id', repeated(65)),
  // The order header trims only HTTP's optional whitespace, space and tab.
  // The pin header predates it and also trims other Unicode whitespace; this
  // case does not bind it.
  orderOnly(header('a no-break space around an id', ' alpha')),
  list('an empty list', []),
  // A port whose option type cannot hold anything but strings has no way to
  // send these two and skips them.
  list('a list item that is not a string', ['alpha', 7]),
  list('a null list item', [null]),
  // A list's ids are taken as given: only a header is split and trimmed.
  list('a list item with spaces around it', [' alpha']),
  list('a list item holding two ids', ['alpha, beta']),
]);

/** One deployment of a DeploymentGroup, in the Group's base order. */
export interface ProviderOrderMember {
  readonly deploymentId: string;
  readonly providerId: string;
}

/** One call's effective provider order over one DeploymentGroup. */
export interface ProviderOrderCase {
  readonly name: string;
  /** The Group's members able to serve the call, in base order: the operator's order where one is set, else the catalogue default. */
  readonly members: readonly ProviderOrderMember[];
  /** The providers of this host's configuration: every provider some deployment here is on. */
  readonly known: readonly string[];
  /** The caller's parsed order, or null when the call carries none. */
  readonly order: readonly string[] | null;
  /** The call's parsed pin, or null when it carries none. */
  readonly pin: readonly string[] | null;
  /** The deployment a stored continuation is bound to, or null. */
  readonly continuation: string | null;
  /**
   * The deployments to try, in order; or the refusal and the header it names.
   * `unknown-provider` is `400 invalid_request`; `provider-not-served` is
   * `422 provider_not_served`, which only the pin raises.
   */
  readonly expected:
    | { readonly deployments: readonly string[] }
    | { readonly refused: 'unknown-provider' | 'provider-not-served'; readonly param: ProviderIdListHeader };
}

const member = (deploymentId: string, providerId: string): ProviderOrderMember => ({ deploymentId, providerId });
const ALPHA = member('alpha-1', 'alpha');
const ALPHA_TWO = member('alpha-2', 'alpha');
const BETA = member('beta-1', 'beta');
const GAMMA = member('gamma-1', 'gamma');
const DELTA = member('delta-1', 'delta');
const THREE = [ALPHA, BETA, GAMMA];
const FOUR = [ALPHA, BETA, GAMMA, DELTA];
// `epsilon` is a provider here that serves none of these Groups; `zeta` and
// `eta` are no provider here.
const KNOWN = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];

const orderCase = (
  name: string,
  members: readonly ProviderOrderMember[],
  call: { readonly order?: readonly string[]; readonly pin?: readonly string[]; readonly continuation?: string },
  expected: ProviderOrderCase['expected'],
): ProviderOrderCase => ({
  name, members, known: KNOWN, order: call.order ?? null, pin: call.pin ?? null, continuation: call.continuation ?? null, expected,
});
const tries = (...deployments: readonly string[]) => ({ deployments });
const unknownIn = (param: ProviderIdListHeader) => ({ refused: 'unknown-provider' as const, param });
const notServed = { refused: 'provider-not-served', param: PROVIDER_PIN_HEADER_NAME } as const;

export const PROVIDER_ORDER_CASES: readonly ProviderOrderCase[] = Object.freeze([
  orderCase('no caller order keeps the base order', THREE, {}, tries('alpha-1', 'beta-1', 'gamma-1')),
  orderCase('a full caller order replaces the base order', THREE, { order: ['gamma', 'alpha', 'beta'] }, tries('gamma-1', 'alpha-1', 'beta-1')),
  orderCase('named providers come first and the rest keep the base order', FOUR, { order: ['delta', 'beta'] }, tries('delta-1', 'beta-1', 'alpha-1', 'gamma-1')),
  orderCase('a provider\'s deployments keep their base order at its rank', [ALPHA, BETA, ALPHA_TWO], { order: ['alpha'] }, tries('alpha-1', 'alpha-2', 'beta-1')),
  orderCase('naming a later provider moves it ahead of every deployment of an earlier one', [ALPHA, BETA, ALPHA_TWO], { order: ['beta'] }, tries('beta-1', 'alpha-1', 'alpha-2')),
  orderCase('a provider here that does not serve the Group is ignored', THREE, { order: ['epsilon', 'gamma'] }, tries('gamma-1', 'alpha-1', 'beta-1')),
  orderCase('an order naming only providers that do not serve keeps the base order', THREE, { order: ['epsilon'] }, tries('alpha-1', 'beta-1', 'gamma-1')),
  orderCase('an order naming an id that is no provider here is refused', THREE, { order: ['gamma', 'zeta'] }, unknownIn(PROVIDER_ORDER_HEADER_NAME)),
  orderCase('the order is checked before the pin', THREE, { order: ['zeta'], pin: ['eta'] }, unknownIn(PROVIDER_ORDER_HEADER_NAME)),
  orderCase('a pin naming an id that is no provider here is refused under the pin header', THREE, { order: ['gamma'], pin: ['zeta'] }, unknownIn(PROVIDER_PIN_HEADER_NAME)),
  orderCase('the pin filters and the order ranks', FOUR, { order: ['delta', 'gamma'], pin: ['beta', 'delta'] }, tries('delta-1', 'beta-1')),
  orderCase('the order of ids in a pin is no preference', THREE, { pin: ['gamma', 'beta'] }, tries('beta-1', 'gamma-1')),
  orderCase('a pin that leaves nothing to serve is refused whatever the order', THREE, { order: ['alpha'], pin: ['epsilon'] }, notServed),
  orderCase('a continuation bound to a deployment ignores the order', THREE, { order: ['gamma', 'alpha'], continuation: 'beta-1' }, tries('beta-1')),
  orderCase('a continuation the pin leaves out is refused', THREE, { pin: ['alpha'], continuation: 'beta-1' }, notServed),
  orderCase('an order naming an id that is no provider here is refused on a continuation too', THREE, { order: ['zeta'], continuation: 'beta-1' }, unknownIn(PROVIDER_ORDER_HEADER_NAME)),
]);
