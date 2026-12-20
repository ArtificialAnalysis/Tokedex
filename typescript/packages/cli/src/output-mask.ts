/** Visible replacement contains no ASCII bearer characters, including for short credentials. */
export const maskedValue = '█';

const secretField = /token|secret|password|key|credential|authorization|cookie/iu;
const linkValue = /([?&#])([^=?&#\s]+)=([^&#\s"'<>]*)/gu;
// Also stop at ?, so a secret parameter in a nested query (next=/?reset=x) is read on its own.
const nestedLinkValue = /([?&#])([^=?&#\s]+)=([^&#?\s"'<>]*)/gu;
// The boundary prevents restarting a greedy name scan at every character of
// a long ordinary string. Classification happens after linear tokenization.
const assignment = /(?<![a-z0-9_-])((['"]?)([a-z_][a-z0-9_-]*)\2\s*[:=]\s*)(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s,;&#"'<>}]+))/giu;
const credentialValue = /tokedex_[a-zA-Z0-9]+_[a-zA-Z0-9_-]+|\b[Bb][Ee][Aa][Rr][Ee][Rr]\s+([a-zA-Z0-9._~+/-]+=*)/gu;
const maxDepth = 32;
/** The nodes a masker visits by default: enough for a 1 MiB reply. */
const defaultMaxNodes = 100_000;
const responseAliasMinLength = 8;
// Response strings whose grammar cannot carry a credential: a time in RFC 3339 syntax to at most nanoseconds that
// Date.parse accepts (which rolls an impossible day such as 02-30 over rather than refusing it), or a gateway
// entity id (`ENTITY_ID_PATTERN`). Under a secret name they still mask in place, but are never
// learned as echo aliases, so the same public value prints elsewhere.
const noAlias = (value: string) => /^[a-z]{2,4}_(?:[0-9A-HJKMNP-TV-Z]{26}|default)$/u.test(value)
  || (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value) && Number.isFinite(Date.parse(value)));
// A link fragment or an unquoted link parameter value made only of the
// characters that join link parts (or empty) is never learned as an alias;
// a quoted or escaped value is.
const joining = /^[\s&=?#"'<>]*$/u;
export type MaskLimit = 'depth' | 'nodes' | 'secret count' | 'work budget' | 'name collision';

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const str = (value: unknown) => typeof value === 'string';
const strings = (value: unknown) => Array.isArray(value) && value.every(str);
const oneOf = (...terms: string[]) => (value: unknown) => typeof value === 'string' && terms.includes(value);
// A gateway key id: a ULID in Crockford base32.
const keyId = (value: unknown) => typeof value === 'string' && /^[0-9A-HJKMNP-TV-Z]{26}$/u.test(value);
// A key's display name as the gateway accepts one: 1 to 64 UTF-16 code units, no control
// characters or surrounding spaces. It prints because a key name is public by gateway contract,
// unless the output of its masking call shows more positions of a known or learned token's random
// body than that token's format allows (`v2Limit`, `vkLimit`) and the name shows some of them; an
// opaque secret that matches no known or learned token prints too.
// tokedex_ credentials, Bearer text and other known or learned secrets still mask.
const displayName = (value: unknown) => typeof value === 'string' && value.length >= 1 && value.length <= 64
  && !/\p{Cc}/u.test(value) && value.trim() === value;
type Fields = Readonly<Record<string, (value: unknown) => boolean>>;
// Key summaries exactly as an access review lists them: every required field and no other, each of its type.
const summaries = (required: Fields, optional: Fields = {}) => (value: unknown) => Array.isArray(value) && value.every((entry) =>
  record(entry) && Object.keys(required).every((name) => Object.hasOwn(entry, name)) && Object.entries(entry).every(([name, child]) =>
    Object.hasOwn(required, name) ? required[name]!(child) : Object.hasOwn(optional, name) && optional[name]!(child)));
const keySummary = { keyId: str, name: str, workspaceId: str };
const models = (value: unknown) => value === 'all' || strings(value);
// A budget limit in nano-USD: positive, at most $1M.
const budgetNanoUsd = (value: number) => Number.isSafeInteger(value) && value > 0 && value <= 1e15;
// The gateway's money grammar: a canonical decimal USD amount with at most 9 places.
const usdAmount = (value: unknown) => {
  const match = typeof value === 'string' ? /^(0|[1-9]\d{0,8})(?:\.(\d{1,9}))?$/u.exec(value) : null;
  return match !== null && budgetNanoUsd(Number(match[1]) * 1e9 + Number((match[2] ?? '').padEnd(9, '0')));
};
// A budget setting as the API sends it ({ window, limit: "5.00" }) or a review's change shows it ({ window, limitNanoUsd }).
const budget = (value: unknown) => record(value) && Object.keys(value).length === 2 && oneOf('day', 'week', 'month', 'total')(value.window)
  && (usdAmount(value.limit) || (typeof value.limitNanoUsd === 'number' && budgetNanoUsd(value.limitNanoUsd)));
// An attribution directory: key ids to { name: display name or null, state }.
const keyDirectory = (value: unknown) => record(value) && Object.entries(value).every(([id, entry]) => keyId(id) && record(entry)
  && Object.keys(entry).length === 2 && (entry.name === null || displayName(entry.name))
  && oneOf('active', 'disabled', 'expired', 'revoked', 'deleted')(entry.state));

/** Links a caller may vouch for by passing their exact text in `publicLinks`. */
type LinkContract = 'alert-links' | 'observability-request';
/** Where a name=value pair was read: a JSON field, text, or a query parameter of a vouched link with its route. */
type Site = 'field' | 'text' | { readonly kind: LinkContract; readonly route: string };

interface Contract {
  readonly value: (value: unknown) => boolean;
  /** Whether the name is public as a JSON field. */
  readonly field: boolean;
  /** The vouched links, by contract and exact route, whose query parameter of this name is public. */
  readonly links: readonly (readonly [LinkContract, string])[];
}
const field = (value: Contract['value']): Contract => ({ value, field: true, links: [] });

/**
 * Gateway fields whose key-like name is public by contract, each with the
 * structure its value must have; any other value under the name is secret.
 * Null is public where the name is public as a JSON field. A container is
 * public only as such: its children are judged by their own names. No name is
 * public in free text, and a query parameter only in a link a caller vouched
 * for whose route is listed here: the alerts inbox's own links (links.ts) and
 * the observability commands' own request paths.
 */
const publicFields = new Map<string, Contract>([
  ['keyId', { ...field(keyId), links: [['observability-request', '/observability/v1/traces'], ['observability-request', '/observability/v1/calls']] }],
  ['spendKey', { value: keyId, field: false, links: [['alert-links', '/spend/']] }],
  ['key', { value: keyId, field: false, links: [['alert-links', '/api-keys/']] }],
  ['keyLabel', field((value) => value === 'master key' || (typeof value === 'string' && /^virtual key [0-9a-f]{6}$/u.test(value)) || keyId(value))],
  ['keyHash', field((value) => typeof value === 'string' && /^key_[0-9a-f]{16}$/u.test(value))],
  ['keyKind', field(oneOf('personal', 'workspace'))],
  ['keyName', field(displayName)],
  ['keysLosingModels', field((value) => summaries({ ...keySummary, before: models, after: models }, { restricted: strings, providerOff: strings })(value)
    || count(value))],
  ['keysSuspended', field((value) => summaries(keySummary)(value) || count(value))],
  ['adminKeysRevoked', field(summaries({ keyId: str, name: str }))],
  ['keyBudgetDefault', field(budget)], ['keyBudgetMax', field(budget)], ['keyRpmMax', field(count)], ['maxKeyLifetimeDays', field(count)],
  ['keys', field(keyDirectory)],
  // A custom model on a server that reads a catalogue provider's key names only the provider: a public
  // catalogue id, as the model's own provider field shows it. Environment and stored-key names stay secret.
  ['credential', field((value) => record(value) && Object.keys(value).length === 1 && typeof value['provider'] === 'string'
    && /^[a-z0-9][a-z0-9._-]{0,63}$/u.test(value['provider']))],
]);

/** Whether a field or parameter name makes its value secret: the one classification every masking site uses. */
function secretNamed(name: string, value: unknown, site: Site): boolean {
  if (!secretField.test(name)) return false;
  // A token count, such as inputTokens or contextWindowTokens, is public. Only a JSON field holds a number, so the
  // same name and digits in text or a link, which arrive as a string, still mask.
  if (/[a-z]Tokens$/u.test(name) && !secretField.test(name.slice(0, -'Tokens'.length)) && (value === null || count(value))) return false;
  const contract = publicFields.get(name);
  if (contract === undefined || site === 'text') return true;
  if (site === 'field') return !(contract.field && (value === null || contract.value(value)));
  return !(contract.links.some(([kind, route]) => kind === site.kind && route === site.route) && contract.value(value));
}
const secretParameter = (site: Site, name: string, value?: string) =>
  secretNamed(name.replaceAll('+', ' '), value, site) || /^(?:invite|reset)$/iu.test(name);
// A pair right after ? or & is a vouched link's parameter only if it is one of that link's raw pairs
// (see `linkPairs`), so a pair an encoded &, ? or = makes in a decoded form, or one nested in a value, is text.
const siteAt = (pairs: ReadonlyMap<string, Site>, text: string, index: number, name: string, value: string | undefined): Site =>
  (text[index] === '?' || text[index] === '&') && value !== undefined ? pairs.get(`${name}=${value}`) ?? 'text' : 'text';

// A recognized gateway token's random body. One masking call counts the body positions its whole
// output shows; once more than the format's limit show, every value showing any counted position
// of that body masks, so at least 128 bits stay unseen even when the token's checksum is known; a
// piece shorter than `fragmentLength` still prints. Prefix, key id and the v2 checksum are public
// or derived, and never count.
//   v2 (tokedex_ik_, tokedex_mk_, tokedex_ss_, tokedex_iv_, tokedex_rs_): 43 uniform base62 characters, log2(62) ≈ 5.954 bits
//     each, then a 6-character CRC-32 (accessTokenChecksum) that reveals up to 32 bits. u unseen
//     characters hide u × 5.954 − 32: 27 hide 128.76 and 26 only 122.81, so 43 − 27 = 16 may show.
//   tokedex_vk_: 32 random bytes as 43 base64url characters, 6 bits in each of the first 42 and 4 in the
//     last, no checksum. L shown characters hide at least 256 − 6L: 21 hide 130 and 22 only 124, so 21.
// Only runs of `fragmentLength` or more consecutive body characters count. Shorter pieces do not,
// so a key deliberately split into short pieces is not covered: the floor protects previews and
// accidental pastes, not adversarial splitting.
const tokenFloorBits = 128;
const v2Limit = 43 - Math.ceil((tokenFloorBits + 32) / Math.log2(62));
const vkLimit = Math.floor((32 * 8 - tokenFloorBits) / 6);
const fragmentLength = Math.floor((Math.min(v2Limit, vkLimit) + 1) / 2);
// The checksum is optional: a token copied without it still carries its whole body. Both alphabets
// are unreserved in URLs and plain in JSON, so encoded forms of a run are the run itself.
const recognizedToken = /tokedex_(?:ik|mk|ss|iv|rs)_[0-9A-HJKMNP-TV-Z]{26}_([0-9A-Za-z]{43})(?:[0-9A-Za-z]{6})?|tokedex_vk_[0-9A-HJKMNP-TV-Z]{26}_([0-9A-Za-z_-]{43})/gu;
/** Each recognized token's body in text, with its format's limit. */
const tokenParts = (text: string) => [...text.matchAll(recognizedToken)]
  .map((match): [part: string, limit: number] => match[1] === undefined ? [match[2]!, vkLimit] : [match[1], v2Limit]);
// A copy re-spaced or split by separators still shows its run once every character outside base62
// is removed from both the text and the body. That also drops the - and _ of tokedex_vk_'s base64url,
// so a stripped run counts every body position it spans, from its first character to its last,
// and any - or _ the text shows right beside it.
const base62 = (code: number) => (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
/** The text's base62 characters, and the index in the text of each. */
const stripped = (raw: string) => {
  const from = new Int32Array(raw.length);
  let kept = 0;
  for (let at = 0; at < raw.length; at++) if (base62(raw.charCodeAt(at))) from[kept++] = at;
  return { raw, text: raw.replace(/[^0-9A-Za-z]/gu, ''), from };
};
const pair = (text: string, at: number) => text.charCodeAt(at) * 65536 + text.charCodeAt(at + 1);

function embeddedJson(value: string): unknown {
  if (!/^[\s]*[\[{]/u.test(value)) return undefined;
  try { return JSON.parse(value) as unknown; } catch { return undefined; }
}

function decodedForms(value: string): { forms: string[]; failed: boolean } {
  const forms = [value];
  let failed = false;
  for (let round = 0; round < 2; round++) {
    const current = forms.at(-1)!;
    try { decodeURIComponent(current); } catch { failed = true; }
    // Inspect every escape run even after a failure elsewhere. Invalid UTF-8
    // stays opaque, while valid ASCII escapes in that run are still decoded.
    const next = current.replace(/(?:%[a-f0-9]{2})+/giu, (run) => {
      try { return decodeURIComponent(run); } catch {
        return run.replace(/%([0-7][a-f0-9])/giu, (_match: string, byte: string) => String.fromCharCode(Number.parseInt(byte, 16)));
      }
    });
    if (next === current) break;
    forms.push(next);
  }
  return { forms, failed };
}

function encoded(value: string): string {
  try { return encodeURIComponent(value); } catch { return value; }
}

export interface Masker {
  /** Mask a value whose strings were collected (or are copies of collected strings); masked whole on a limit. */
  mask(value: unknown): unknown;
  /** Whether text contains a known or learned secret in its raw or decoded forms; true on a limit. */
  echoes(text: string): boolean;
  /** The first limit reached, by collection or by any later call. */
  readonly limit: MaskLimit | null;
}

/**
 * One policy, shared by the CLI and the gateway, for API responses and request previews, before jq.
 * Names are intentionally broad: a key-like name is public only for the
 * gateway fields in `publicFields`, holding the structure listed there, and
 * as a query parameter only in a link the caller vouched for in `publicLinks`,
 * so other public key metadata may still be masked. Flagged strings are
 * replaced whole, never reconstructed with safe-looking URL fragments.
 * Over-masking is intentional; there is no disabling this policy.
 * Response-derived aliases (under secret names, and from credential link
 * fragments and parameter values, secret assignments, embedded JSON and Bearer
 * text) shorter than eight characters, and timestamps and gateway entity ids
 * under secret names, are masked only in place, never as echoes elsewhere;
 * a token count under a …Tokens name is public. Request aliases, known bearers and recognized tokedex_
 * credentials have no minimum. Once one `mask` call's output shows more
 * positions of a known or learned token's body than its format's limit, in
 * runs of eight or more, every string showing any of them masks. Arbitrary
 * unknown secrets under innocuous names and encodings beyond two rounds cannot
 * be inferred.
 *
 * `createMasker` learns aliases once from `collectFrom`; each `mask` or
 * `echoes` call has its own work budget and its own count of body positions,
 * so nothing adds up across calls, unless the caller shares `exposure`, a map
 * from each body to its positions, across calls and maskers, whose bodies are
 * then also tracked:
 * - `counted`: every position a call counts is added, and a call masks against
 *   all of them, so a caller that masks each part of one output, counts every
 *   part, then masks each part again, masks every value of an over-limit body.
 * - `printed`: only positions of values that print are added, after a call
 *   completes, for output already shown that cannot be masked any more. A value
 *   that would take a body past its limit masks; one showing only positions
 *   already printed prints. A body first recognised in a later call is counted
 *   from that call; positions earlier calls printed before it was known are not.
 * Bodies past the secret-count limit fail closed. `maskOutput` is the two composed.
 */
export function createMasker(collectFrom: unknown, knownSecrets: readonly string[] = [],
  options: { knownOnly?: boolean; requestRoot?: Record<string, unknown>; onLimit?: (kind: MaskLimit) => void;
    /** A larger node limit, for a read the CLI allows a larger reply. The work budget still applies. */
    maxNodes?: number;
    publicLinks?: { readonly [kind in LinkContract]?: readonly string[] };
    exposure?: { readonly mode: 'counted' | 'printed'; readonly bodies: Map<string, { readonly limit: number; readonly shown: Uint8Array }> } } = {}): Masker {
  const secrets = new Set(knownSecrets.filter((secret) => secret.length > 0));
  // Bodies are matched by runs, not learned as aliases; each one's token already is an alias.
  const parts = new Map<string, number>();
  const addParts = (text: string) => { for (const [part, limit] of tokenParts(text)) parts.set(part, Math.min(limit, parts.get(part) ?? limit)); };
  for (const secret of knownSecrets) addParts(secret);
  const shared = options.exposure?.bodies;
  const forward = options.exposure?.mode === 'printed';
  for (const [part, { limit }] of shared ?? []) parts.set(part, Math.min(limit, parts.get(part) ?? limit));
  const vouched = new Map<string, LinkContract[]>();
  for (const [kind, links] of Object.entries(options.publicLinks ?? {}) as [LinkContract, readonly string[]][]) {
    for (const link of links) vouched.set(link, [...vouched.get(link) ?? [], kind]);
  }
  // The raw query pairs of a link the caller vouched for, by the contract and route it starts
  // with; they run from just after `route?` to the first #, space, quote or angle bracket.
  const linkPairs = (raw: string) => {
    const pairs = new Map<string, Site>();
    if (!vouched.has(raw)) return pairs;
    for (const { links } of publicFields.values()) for (const [kind, route] of links) {
      if (!vouched.get(raw)!.includes(kind) || raw.indexOf(`${route}?`) !== 0) continue;
      for (const pair of raw.slice(route.length + 1).split(/[#\s"'<>]/u, 1)[0]!.split('&')) pairs.set(pair, { kind, route });
    }
    return pairs;
  };
  const flagged = new Set<string>();
  let exceeded: MaskLimit | null = secrets.size > 1024 || parts.size > 1024 ? 'secret count' : null;
  let nodes = 0;
  const remember = (secret: string, floored = false, fromLink = false) => {
    if (floored && secret.length < responseAliasMinLength) return;
    const learn = (alias: string) => { if (alias.length > 0 && !(fromLink && joining.test(alias))) secrets.add(alias); };
    learn(secret);
    for (const form of decodedForms(secret).forms) learn(form);
    // A JSON string nested in another string may escape a credential.
    try { const plain: unknown = JSON.parse(`"${secret}"`); if (typeof plain === 'string') learn(plain); } catch { /* Not JSON-escaped text. */ }
    if (secrets.size > 1024) exceeded ??= 'secret count';
  };
  const collect = (node: unknown, depth: number, sensitive = false, requestAlias = false): void => {
    const fromRequest = requestAlias || (options.requestRoot !== undefined && node === options.requestRoot);
    if (depth > maxDepth) exceeded ??= 'depth';
    if (++nodes > (options.maxNodes ?? defaultMaxNodes)) exceeded ??= 'nodes';
    if (exceeded) return;
    if (typeof node === 'string') {
      // CLI provenance contains public labels such as credential: profile.
      // Only the independently supplied bearer may scrub that envelope.
      if (options.knownOnly) return;
      if (sensitive && (fromRequest || (node.length >= responseAliasMinLength && !noAlias(node)))) remember(node);
      const nested = embeddedJson(node);
      if (nested !== undefined) collect(nested, depth + 1, sensitive, fromRequest);
      const inspection = decodedForms(node);
      if (inspection.failed) flagged.add(node);
      // Response-derived aliases below share the eight-character floor; flagging does not.
      const floored = !fromRequest;
      const pairs = linkPairs(node);
      // No exemptions: inspect raw text and both decoded forms independently.
      for (const text of inspection.forms) {
        let linkMarked = /#(?:reset|invite)\b/iu.test(text);
        // The value is only looked ahead at, so a nested ?name inside it is scanned too.
        // The lookahead stops at 64 characters only so text with many ? stays linear: a
        // longer value is never a vouched pair, and the scans below read it whole.
        for (const match of text.matchAll(/[?&#]([^=?&#\s]+)(?:=(?=([^&#\s"'<>]{0,64}))|(?=[&#\s]|$))/gu)) {
          if (secretParameter(siteAt(pairs, text, match.index, match[1]!, match[2]), match[1]!, match[2])) linkMarked = true;
        }
        if (linkMarked) flagged.add(node);
        // Aliases only protect innocent echoes; none of this text is ever
        // reconstructed for output. Scan fragments once, not every suffix.
        if (linkMarked) for (const fragment of text.split(/([&#\s"'<>])/u)) {
          remember(fragment, floored, true); if (exceeded) return;
        }
        for (const pattern of [linkValue, nestedLinkValue]) for (const match of text.matchAll(pattern)) if (secretParameter(siteAt(pairs, text, match.index, match[2]!, match[3]!), match[2]!, match[3]!)) {
          remember(match[3]!, floored, true); remember(match[3]!.replaceAll('+', ' '), floored, true);
          if (exceeded) return;
        }
        // A pair right after ?, & or # is part of a link, read as the link scans read it;
        // only its unquoted value (match[6]) is a link value for the joining rule.
        for (const match of text.matchAll(assignment)) {
          const introducer = text[match.index - 1];
          if (!secretNamed(match[3]!, match[4] ?? match[5] ?? match[6]!, siteAt(pairs, text, match.index - 1, match[3]!, match[6]))) continue;
          flagged.add(node); remember(match[4] ?? match[5] ?? match[6]!, floored, match[6] !== undefined && introducer !== undefined && '?&#'.includes(introducer));
          if (exceeded) return;
        }
        for (const match of text.matchAll(credentialValue)) {
          // A response Bearer value shares the floor; recognized tokedex_ credentials keep none.
          flagged.add(node); remember(match[1] ?? match[0], match[1] !== undefined && floored); if (exceeded) return;
        }
        addParts(text);
        if (parts.size > 1024) { exceeded ??= 'secret count'; return; }
      }
    } else if (Array.isArray(node)) {
      for (const child of node) collect(child, depth + 1, sensitive, fromRequest);
    } else if (node !== null && typeof node === 'object') {
      for (const [key, child] of Object.entries(node)) {
        collect(key, depth + 1, false, fromRequest);
        collect(child, depth + 1, sensitive || secretNamed(key, child, 'field'), fromRequest);
      }
    }
  };
  collect(collectFrom, 0);
  if (exceeded) options.onLimit?.(exceeded);
  const collected = exceeded;
  const needles = [...new Set([...secrets].flatMap((secret) => [secret, encoded(secret), encoded(encoded(secret)), JSON.stringify(secret).slice(1, -1)]))]
    .filter((secret) => secret.length > 0).sort((a, b) => b.length - a.length);
  // Every window of `fragmentLength` characters of every body, at every offset, as it stands in the
  // body and in the body stripped to base62, so one lookup per text position finds every run.
  const bodies = [...parts].map(([part, limit]) => ({ part, limit, plain: stripped(part) }));
  const windowsOf = (strip: boolean) => {
    const found = new Map<string, [body: number, offset: number][]>();
    bodies.forEach(({ part, plain }, body) => {
      const text = strip ? plain.text : part;
      for (let offset = 0; offset + fragmentLength <= text.length; offset++) {
        const window = text.slice(offset, offset + fragmentLength);
        const places = found.get(window);
        if (places === undefined) found.set(window, [[body, offset]]); else places.push([body, offset]);
      }
    });
    // Each window's first two characters as one number, so most positions are passed over without a slice.
    return { found, heads: new Set([...found.keys()].map((window) => pair(window, 0))) };
  };
  const windows = windowsOf(false);
  const strippedWindows = windowsOf(true);
  // A tokedex_vk_ body holding - or _ has stripped windows of its own, which pure base62 text can match too.
  const strippedDiffers = bodies.some(({ part, plain }) => plain.text !== part);
  /** Per body, the positions shown. */
  type Shown = Map<number, Uint8Array>;
  const union = (into: Shown, body: number, positions: Uint8Array) => {
    const all = into.get(body);
    if (all === undefined) into.set(body, positions.slice()); else positions.forEach((on, at) => { if (on) all[at] = 1; });
  };
  // Positions earlier calls sharing `exposure` counted or printed.
  const earlier = (body: number) => shared?.get(bodies[body]!.part)?.shown;
  const overLimit = (shown: Shown) => new Set([...shown].filter(([body, positions]) => {
    const before = earlier(body);
    return positions.reduce((sum, on, at) => sum + (on | (before?.[at] ?? 0)), 0) > bodies[body]!.limit;
  }).map(([body]) => body));
  // Whether text shows a position of an over-limit body; in `printed` mode, one not printed before.
  const reveals = (shown: Shown, exposed: ReadonlySet<number>) => [...shown].some(([body, positions]) =>
    exposed.has(body) && positions.some((on, at) => on === 1 && !(forward && earlier(body)?.[at] === 1)));
  const share = (shown: Shown) => {
    if (shared === undefined) return;
    for (const [body, positions] of shown) {
      const { part, limit } = bodies[body]!;
      const entry = shared.get(part) ?? { limit, shown: new Uint8Array(part.length) };
      shared.set(part, entry);
      positions.forEach((on, at) => { if (on) entry.shown[at] = 1; });
    }
  };
  type Seen = { secret: boolean; shown: Shown; cost: number };
  // One work budget per call; a call that reaches any limit reports it and fails closed.
  const call = <T>(run: (examine: (node: string, charge: boolean) => Seen, stop: (kind: MaskLimit) => void) => T, failed: T, done?: () => void): T => {
    if (collected) return failed;
    let work = 0;
    let reached: MaskLimit | null = null;
    const stop = (kind: MaskLimit) => { reached ??= kind; };
    const spend = (cost: number) => { work += cost; if (work > 16 * 1024 * 1024) stop('work budget'); return reached !== null; };
    // The body positions a text shows in runs of at least `fragmentLength`. Every such run is the
    // union of its windows, each found by the lookup where it starts, so the hits mark exactly the
    // positions those runs show. One slide costs one per character however many tokens are known
    // or learned; each hit pays for its marks.
    const show = (text: string, shown: Shown) => {
      const mark = (body: number, from: number, to: number) => {
        let positions = shown.get(body);
        if (positions === undefined) shown.set(body, positions = new Uint8Array(bodies[body]!.part.length));
        positions.fill(1, from, to + 1);
      };
      const slide = (scanned: string, among: typeof windows, hit: (at: number, body: number, offset: number) => void) => {
        for (let at = 0; at + fragmentLength <= scanned.length; at++) {
          if (!among.heads.has(pair(scanned, at))) continue;
          const places = among.found.get(scanned.slice(at, at + fragmentLength));
          if (places !== undefined) for (const [body, offset] of places) { if (spend(bodies[body]!.part.length)) return; hit(at, body, offset); }
        }
      };
      slide(text, windows, (_at, body, offset) => mark(body, offset, offset + fragmentLength - 1));
      const whole = stripped(text);
      if (whole.text === text && !strippedDiffers) return;
      slide(whole.text, strippedWindows, (at, body, offset) => {
        const { part, plain } = bodies[body]!;
        let [start, end] = [plain.from[offset]!, plain.from[offset + fragmentLength - 1]!];
        let [before, after] = [whole.from[at]!, whole.from[at + fragmentLength - 1]!];
        while (start > 0 && before > 0 && !base62(part.charCodeAt(start - 1)) && text[before - 1] === part[start - 1]) { start--; before--; }
        while (end + 1 < part.length && after + 1 < text.length && !base62(part.charCodeAt(end + 1)) && text[after + 1] === part[end + 1]) { end++; after++; }
        mark(body, start, end);
      });
    };
    // A string's raw and decoded forms: whether one holds a known or learned secret, and the body
    // positions they show. Each form costs one slide per needle, and two more when bodies are known.
    const seen = new Map<string, Seen>();
    const examine = (node: string, charge: boolean): Seen => {
      const known = seen.get(node);
      if (known !== undefined) { if (charge) spend(known.cost); return known; }
      const found: Seen = { secret: false, shown: new Map(), cost: 0 };
      seen.set(node, found);
      const forms = decodedForms(node).forms;
      for (const form of forms) {
        const cost = form.length * (needles.length + (bodies.length > 0 ? 2 : 0));
        found.cost += cost;
        if (spend(cost) || needles.some((needle) => form.includes(needle))) { found.secret = true; return found; }
      }
      if (bodies.length > 0) for (const form of forms) { show(form, found.shown); if (reached !== null) found.secret = true; }
      return found;
    };
    const result = run(examine, stop);
    if (reached === null) { done?.(); return result; }
    exceeded ??= reached;
    options.onLimit?.(reached);
    return failed;
  };
  return {
    get limit() { return exceeded; },
    echoes: (text) => call((examine) => {
      const found = examine(text, true);
      if (found.secret) return true;
      if (!forward) share(found.shown);
      return reveals(found.shown, overLimit(found.shown));
    }, true),
    mask: (value) => { const printedNow: Shown = new Map(); return call((examine, stop) => {
      const maskedField = (key: string, child: unknown) => !options.knownOnly && secretNamed(key, child, 'field');
      // First count, per body, the positions every string the output would otherwise print shows, so
      // a body shown past its limit across the whole output masks in every field, earlier ones too.
      const total: Shown = new Map();
      const count = (node: unknown, depth: number): void => {
        if (depth > maxDepth) return;
        if (Array.isArray(node)) { for (const child of node) count(child, depth + 1); return; }
        if (node !== null && typeof node === 'object') {
          for (const [key, child] of Object.entries(node)) { count(key, depth + 1); if (!maskedField(key, child)) count(child, depth + 1); }
          return;
        }
        if (typeof node === 'string' && flagged.has(node)) return;
        const found = examine(String(node), true);
        if (!found.secret) for (const [body, positions] of found.shown) union(total, body, positions);
      };
      count(value, 0);
      if (!forward) share(total);
      const exposed = overLimit(total);
      const secret = (text: string) => {
        const found = examine(text, false);
        return found.secret || reveals(found.shown, exposed);
      };
      // A string that prints whole, nested JSON included, adds its positions to what this call printed.
      const printed = (text: string, top: boolean) => {
        if (top && forward) for (const [body, positions] of examine(text, false).shown) union(printedNow, body, positions);
      };
      const walk = (node: unknown, depth: number, top = true): unknown => {
        if (depth > maxDepth) return maskedValue;
        if (typeof node === 'string') {
          if (flagged.has(node) || secret(node)) return maskedValue;
          const nested = embeddedJson(node);
          if (nested !== undefined && JSON.stringify(walk(nested, depth + 1, false)) !== JSON.stringify(nested)) return maskedValue;
          printed(node, top);
          return node;
        }
        if (Array.isArray(node)) return node.map((child) => walk(child, depth + 1, top));
        if (node !== null && typeof node === 'object') {
          const result: Record<string, unknown> = {};
          for (const [key, child] of Object.entries(node)) {
            const safeKey = String(walk(key, depth + 1, top));
            // Never invent growing replacement names or silently overwrite entries.
            if (Object.hasOwn(result, safeKey)) { stop('name collision'); return maskedValue; }
            Object.defineProperty(result, safeKey, { value: maskedField(key, child) ? maskedValue : walk(child, depth + 1, top), enumerable: true });
          }
          return result;
        }
        if (secret(String(node))) return maskedValue;
        printed(String(node), top);
        return node;
      };
      return walk(value, 0);
    }, maskedValue, () => {
      // Every body this call knew is tracked from here on, shown or not.
      share(new Map(bodies.map((_, body) => [body, new Uint8Array(bodies[body]!.part.length)])));
      if (forward) share(printedNow);
    }); },
  };
}

/** Learn aliases from a value and mask it with them (`createMasker` once, then `mask`). */
export function maskOutput(value: unknown, knownSecrets: readonly string[] = [],
  options: { knownOnly?: boolean; requestRoot?: Record<string, unknown>; onLimit?: (kind: MaskLimit) => void;
    publicLinks?: { readonly [kind in LinkContract]?: readonly string[] };
    exposure?: { readonly mode: 'counted' | 'printed'; readonly bodies: Map<string, { readonly limit: number; readonly shown: Uint8Array }> } } = {}): unknown {
  return createMasker(value, knownSecrets, options).mask(value);
}
