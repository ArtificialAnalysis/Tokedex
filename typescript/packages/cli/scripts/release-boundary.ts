import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, relative, sep } from 'node:path';
import { domainToASCII, fileURLToPath } from 'node:url';
import stripJsonComments from 'strip-json-comments';

export const MANAGED_ROUTER_PHRASE = 'managed router';
export const PREVIEW_KEY_VARIABLE = 'AA_ROUTER_API_KEY_PREVIEW';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SCANNER_INSTALLER = 'scripts/install-gitleaks.sh';
const CANARY_RULE = 'tokedex-release-scan-canary';
// gitleaks' default rules without its global path allowlist; see the file's header.
const SCANNER_RULES = new URL('./gitleaks.toml', import.meta.url);
const GLOBAL_ALLOWLIST = '[allowlist]\ndescription = "global allow lists"\nregexes = [\n';
/** Shown in place of a file name that a diagnostic must not print. */
export const WITHHELD = '[file name withheld]';

export class ReleaseBoundaryError extends Error {
  readonly reason: 'identity' | 'authority' | 'limit' | 'packing' | 'extraction' | 'missing' | 'gateway'
    | 'allowance' | 'unused' | 'secret' | 'suppression' | 'scanner' | 'scan';
  constructor(reason: ReleaseBoundaryError['reason'], file?: string, rule?: string) {
    super(reason === 'identity' ? `Managed deployment identity in release file: ${file} (${rule} rule)`
      : reason === 'authority' ? 'Invalid managed Worker scan authority.'
      : reason === 'limit' ? 'CLI release scan limit exceeded.'
      : reason === 'missing' ? `CLI release required packed file missing: ${file}`
      : reason === 'gateway' ? `Gateway runtime or type dependency in CLI release file: ${file}`
      : reason === 'allowance' ? 'Invalid release allowance.'
      : reason === 'unused' ? `Release allowance matches nothing in release file: ${file} (${rule} rule)`
      : reason === 'secret' ? `Secret in release file: ${file} (${rule})`
      : reason === 'suppression' ? `Secret scanner suppression file in release: ${file}`
      // The file argument carries the required version.
      : reason === 'scanner' ? (file ? `install gitleaks ${file}: on Linux x64 run ${SCANNER_INSTALLER} <directory> and put that directory on PATH; elsewhere install exactly that version with Homebrew or by hand from https://github.com/gitleaks/gitleaks/releases/tag/v${file}`
        : `Release secret scanner configuration is missing or invalid; ${SCANNER_INSTALLER} and .gitleaks.toml are required.`)
      : reason === 'scan' ? 'Release secret scan failed; its output is not shown.'
      : reason === 'extraction' ? 'CLI release extraction failed.' : 'CLI release packing failed.');
    this.reason = reason;
  }
}

export interface ReleaseRule {
  kind: 'term' | 'zone' | 'route-host' | 'public-host';
  value: string;
}

function invalidAuthority(): never {
  throw new ReleaseBoundaryError('authority');
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidAuthority();
  return value as Record<string, unknown>;
}

function string(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim()) invalidAuthority();
  return value;
}

function domain(value: unknown): string {
  const host = string(value).toLowerCase();
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(host)) invalidAuthority();
  return host;
}

function entries(object: Record<string, unknown>, key: string): Record<string, unknown>[] {
  if (!(key in object)) return [];
  const value = object[key];
  if (!Array.isArray(value)) invalidAuthority();
  return value.map(record);
}

type ReleaseInventory = ReadonlyMap<string, { readonly bytes: Uint8Array }>;

const DOCS_SOURCE = 'docs-website/src/lib/nav-data.mjs';

function committedDocs(sourceRoot: string): Buffer | undefined {
  if (!existsSync(join(sourceRoot, '.git'))) return undefined;
  const blob = spawnSync('git', ['-C', sourceRoot, 'show', `HEAD:${DOCS_SOURCE}`], { encoding: 'buffer' });
  if (blob.status !== 0) invalidAuthority();
  return blob.stdout;
}

/**
 * The managed Worker's directory, if this checkout knows one: the directory
 * TOKEDEX_MANAGED_WORKER_DIR names for the default root (aa-router's CI sets it
 * to its Worker, which lives outside this tree), or `typescript/apps/cloudflare-worker`
 * under a root that has `typescript/apps`.
 */
function managedWorkerDirectory(sourceRoot: string): string | undefined {
  const named = sourceRoot === REPOSITORY_ROOT ? process.env.TOKEDEX_MANAGED_WORKER_DIR : undefined;
  if (named) return named;
  const apps = join(sourceRoot, 'typescript/apps');
  return existsSync(apps) ? join(apps, 'cloudflare-worker') : undefined;
}

function workerIdentities(worker: string) {
  const cli = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { name: string };
  const publicName = cli.name.split('/')[0]!.replace(/^@/u, '');
  const terms = new Set([MANAGED_ROUTER_PHRASE, PREVIEW_KEY_VARIABLE]);
  const zones = new Set<string>();
  const routes = new Set<string>();
  const add = (value: unknown) => { terms.add(string(value)); };
  const visit = (value: unknown): void => {
    const deployment = record(value);
    const name = string(deployment.name);
    // The root Worker keeps its private identity while shared packages use Tokedex.
    if (name !== publicName && name !== 'aa-router') add(name);
    if ('account_id' in deployment) add(deployment.account_id);
    for (const route of entries(deployment, 'routes')) {
      const zone = domain(route.zone_name);
      const host = domain(string(route.pattern).replace(/^https?:\/\//u, '').split('/')[0]!.replace(/^\*\./u, ''));
      if (host !== zone && !host.endsWith(`.${zone}`)) invalidAuthority();
      // A written backslash before t, n or r, or x or u with hex digits, also
      // reads as an escape, which would hide those first letters from every view.
      if ([zone, host].some((value) => /^(?:[tnr]|x[a-f0-9]{2}|u[a-f0-9]{4})/u.test(value))) invalidAuthority();
      zones.add(zone);
      routes.add(host);
    }
    for (const [key, field] of [
      ['tail_consumers', 'service'], ['services', 'service'],
      ['analytics_engine_datasets', 'dataset'],
    ] as const) {
      for (const binding of entries(deployment, key)) add(binding[field]);
    }
    for (const database of entries(deployment, 'd1_databases')) {
      add(database.database_name);
      for (const field of ['database_id', 'preview_database_id']) if (field in database) add(database[field]);
    }
    for (const namespace of entries(deployment, 'kv_namespaces')) {
      // Local-only bindings may omit IDs, but are still binding objects.
      string(namespace.binding);
      for (const field of ['id', 'preview_id']) if (field in namespace) add(namespace[field]);
    }
    for (const bucket of entries(deployment, 'r2_buckets')) {
      add(bucket.bucket_name);
      if ('preview_bucket_name' in bucket) add(bucket.preview_bucket_name);
    }
    if ('queues' in deployment) {
      const queues = record(deployment.queues);
      for (const producer of entries(queues, 'producers')) add(producer.queue);
      for (const consumer of entries(queues, 'consumers')) {
        add(consumer.queue);
        if ('dead_letter_queue' in consumer) add(consumer.dead_letter_queue);
      }
    }
    if ('env' in deployment) for (const environment of Object.values(record(deployment.env))) visit(environment);
  };
  for (const file of ['wrangler.jsonc', 'wrangler.tail.jsonc']) {
    const source = readFileSync(join(worker, file), 'utf8');
    let config: unknown;
    try { config = JSON.parse(stripJsonComments(source, { trailingCommas: true })); }
    catch { invalidAuthority(); }
    visit(config);
  }
  return { terms, zones, routes };
}

/** The private repository retains the names that its CLI release must exclude. */
function releaseIdentities(file: string) {
  const source = record(JSON.parse(readFileSync(file, 'utf8')));
  const values = (key: string, parse: (value: unknown) => string) => {
    const list = source[key];
    if (!Array.isArray(list) || list.length === 0) invalidAuthority();
    return new Set(list.map(parse));
  };
  const terms = values('terms', string);
  terms.add(MANAGED_ROUTER_PHRASE);
  terms.add(PREVIEW_KEY_VARIABLE);
  const zones = values('zones', domain);
  const routes = values('hosts', domain);
  for (const host of routes) {
    if (![...zones].some((zone) => host === zone || host.endsWith(`.${zone}`))) invalidAuthority();
  }
  return { terms, zones, routes };
}

export function managedReleasePolicy(sourceRoot = REPOSITORY_ROOT, inventory?: ReleaseInventory,
  identitiesFile = sourceRoot === REPOSITORY_ROOT ? process.env.TOKEDEX_CLI_RELEASE_IDENTITIES : undefined): readonly ReleaseRule[] {
  const worker = managedWorkerDirectory(sourceRoot);
  if (worker === undefined && identitiesFile === undefined) return [];
  const { terms, zones, routes } = identitiesFile === undefined ? workerIdentities(worker!) : releaseIdentities(identitiesFile);
  // Read a literal rather than importing the website (or evaluating its code).
  const docsBytes = inventory ? inventory.get(DOCS_SOURCE)?.bytes : committedDocs(sourceRoot);
  const docs = docsBytes ? Buffer.from(docsBytes).toString('utf8') : readFileSync(join(sourceRoot, DOCS_SOURCE), 'utf8');
  const origins = [...docs.matchAll(/^export\s+const\s+CANONICAL_URL\s*=\s*(['"])([^'"\r\n]+)\1\s*;/gmu)];
  if (origins.length !== 1) invalidAuthority();
  let origin: URL;
  try { origin = new URL(origins[0]![2]!); }
  catch { invalidAuthority(); }
  if (origin.protocol !== 'https:' || origin.href !== `${origin.origin}/` || origin.origin !== origins[0]![2]) invalidAuthority();
  // The docs host is the only in-code exemption; it must not name managed authority.
  const docsHost = domain(origin.hostname);
  if ([...terms].some((term) => docsHost.includes(term.toLowerCase())) || [...routes].some((route) => docsHost.endsWith(route))) invalidAuthority();
  return [
    ...[...terms].map((value): ReleaseRule => ({ kind: 'term', value })),
    ...[...zones].map((value): ReleaseRule => ({ kind: 'zone', value })),
    ...[...routes].map((value): ReleaseRule => ({ kind: 'route-host', value })),
    { kind: 'public-host', value: docsHost },
  ];
}

function decodePercent(text: string): string {
  for (let depth = 0; depth < 64; depth++) {
    const decoded = text.replace(/(?:%[a-f0-9]{2})+/giu, (encoded) => {
      try { return decodeURIComponent(encoded); }
      // An invalid byte must not keep the valid bytes of its run encoded.
      catch { return Buffer.from(encoded.replaceAll('%', ''), 'hex').toString('utf8'); }
    });
    if (decoded === text) return decoded;
    text = decoded;
  }
  throw new ReleaseBoundaryError('limit');
}

type DecodedView = 'escape' | 'javascript';

// A backslash run is a network path unless it is the prefix of an escape: in
// the escape view a long escape; in the JavaScript view also a single-letter or
// octal one, and that view decodes legacy octal, single-letter and identity
// escapes. The identity scan folds case; the secret scan must preserve it.
function decode(text: string, view: DecodedView, preserveCase = false): string {
  const fold = (value: string) => preserveCase ? value : value.toLowerCase();
  const prefix = view === 'escape' ? /^(?:u[a-fA-F0-9]{4}|u\{[a-fA-F0-9]{1,6}\}|x[a-fA-F0-9]{2})/u
    : /^(?:[bfnrtv0-7]|u[a-fA-F0-9]{4}|u\{[a-fA-F0-9]{1,6}\}|x[a-fA-F0-9]{2})/u;
  let normalized = fold(text);
  // Iterate to cover nested encodings and JSON/regexp escapes in packed maps.
  for (let depth = 0; depth < 64; depth++) {
    const decoded = fold(decodePercent(normalized)
      // A source-escaped control immediately before a forward slash is not a
      // backslash separator itself. Do not split nested CRLF escape sequences.
      .replace(/\\(?:u(?:\{0*([9adAD])\}|000([9adAD]))|x0([9adAD])|([tnr]))(?=\/)/gu,
        (_, braced: string | undefined, hex: string | undefined, byte: string | undefined, literal: string | undefined) =>
          literal ? ({ t: '\t', n: '\n', r: '\r' } as Record<string, string>)[literal]!
            : String.fromCharCode(parseInt(braced ?? hex ?? byte!, 16)))
      // Preserve network-path entries before escape decoding can interpret the
      // first hostname letter as a short escape (for example, a leading n).
      .replace(/(?<![\p{L}\p{N}\p{M}_.:/\\-])(?:[/\\][\t\n\r]*){2,}/gu, (run: string, offset: number, whole: string) =>
        (view === 'javascript' && !run.endsWith('\\')) || !prefix.test(whole.slice(offset + run.length)) ? '//' : run)
      // Decode escapes atomically so a literal backslash before an encoded
      // control is preserved as a URL separator, including in JSON metadata.
      .replace(view === 'javascript'
        ? /\\(?:u(?:\{([a-fA-F0-9]{1,6})\}|([a-fA-F0-9]{4}))|x([a-fA-F0-9]{2})|([0-3][0-7]{0,2}|[4-7][0-7]?)|([^\n\r\u2028\u2029]))/gu
        : /\\(?:u(?:\{([a-fA-F0-9]{1,6})\}|([a-fA-F0-9]{4}))|x([a-fA-F0-9]{2})|()([\\tnr./:-]))/gu,
        (_, braced: string | undefined, hex: string | undefined, byte: string | undefined, octal: string | undefined, literal: string | undefined) => {
          if (braced ?? hex) return String.fromCodePoint(Math.min(parseInt(braced ?? hex!, 16), 0x10ffff));
          if (byte) return String.fromCharCode(parseInt(byte, 16));
          // NUL, backspace, form feed and vertical tab separate words.
          if (octal) return parseInt(octal, 8) === 0 ? ' ' : String.fromCharCode(parseInt(octal, 8));
          return ({ t: '\t', n: '\n', r: '\r', b: ' ', f: ' ', v: ' ' } as Record<string, string>)[literal!] ?? literal!;
        })
      // JavaScript removes a backslash plus one LineTerminatorSequence. Wait
      // until preceding escape layers have reduced a backslash run to one;
      // JSON leaves Unicode terminators literal while escaping the backslash.
      // Do not join unescaped line breaks or other prose whitespace.
      .replace(/(?<!\\)\\(?:\r\n|[\n\r\u2028\u2029])/gu, '')
      .replace(/[\u3002\uFF0E\uFF61]/gu, '.')
      // IDNA ignores FEFF; treating it as whitespace can discard a private label.
      .replace(/\uFEFF/gu, ''));
    if (decoded === normalized) return decoded;
    normalized = decoded;
  }
  throw new ReleaseBoundaryError('limit');
}

const DECODED_VIEWS: readonly DecodedView[] = ['escape', 'javascript'];

export type ReleaseIdentityRule = 'term' | 'zone' | 'route-host';

/**
 * A reviewed public value: one rule, the SHA-256 of the case-folded matched
 * text, the exact files where it occurs, and the committed authority for it.
 */
export interface ReleaseAllowance { rule: 'term' | 'zone'; sha256: string; files: readonly string[]; authority: string }

const sha256Of = (text: string) => createHash('sha256').update(text).digest('hex');

function invalidAllowance(): never {
  throw new ReleaseBoundaryError('allowance');
}

const exactPath = (file: unknown) => typeof file === 'string' && file !== '.' && file === posix.normalize(file) &&
  !file.startsWith('/') && !file.endsWith('/') && !file.split('/').includes('..') && !/[*?[\]{}\\\x00-\x1f\x7f]/u.test(file);

function validateAllowances(allowances: readonly ReleaseAllowance[], policy: readonly ReleaseRule[]): void {
  if (!Array.isArray(allowances)) invalidAllowance();
  // Only the fixed terms are not deployment configuration.
  const fixed = new Set([MANAGED_ROUTER_PHRASE, PREVIEW_KEY_VARIABLE].map((value) => value.toLowerCase()));
  const managed = new Set(policy.filter((rule) => rule.kind === 'route-host' || rule.kind === 'term' && !fixed.has(rule.value.toLowerCase()))
    .map((rule) => sha256Of(rule.value.toLowerCase())));
  const keys = new Set<string>();
  for (const allowance of allowances) {
    if (!allowance || typeof allowance !== 'object' || Array.isArray(allowance)) invalidAllowance();
    const { rule, sha256, files, authority, ...extra } = allowance as unknown as Record<string, unknown>;
    if (Object.keys(extra).length || (rule !== 'term' && rule !== 'zone') || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(sha256) ||
      managed.has(sha256) || typeof authority !== 'string' || !authority.trim() || /[\r\n]/u.test(authority) ||
      !Array.isArray(files) || !files.length || new Set(files).size !== files.length || !files.every(exactPath)) invalidAllowance();
    if (keys.has(`${rule}\0${sha256}`)) invalidAllowance();
    keys.add(`${rule}\0${sha256}`);
  }
}

function identityMatches(text: string, policy: readonly ReleaseRule[]): { rule: ReleaseIdentityRule; text: string }[] {
  if (/[\t\n\r]{4097}/u.test(text)) throw new ReleaseBoundaryError('limit');
  const raw = text.toLowerCase();
  const decoded = [...new Set(DECODED_VIEWS.map((view) => decode(text, view)))];
  const publicHosts = new Set(policy.filter((rule) => rule.kind === 'public-host').map((rule) => rule.value));
  const hostOf = (value: string, authority: boolean, terminated = false) => {
    let raw = authority ? value : value.replace(/^[\p{Pi}\p{Pf}\p{Ps}\p{Pe}'"`]+/gu, '');
    if (!authority && !terminated) {
      raw = raw.replace(/[.,;:!?]+$/u, '').replace(/^(\*{1,3}|_{1,3})(.*?)\1$/u, '$2');
    }
    // A URL delimiter establishes the complete authority. Otherwise terminal
    // source/prose punctuation remains outside the host interpretation.
    const host = (terminated ? raw : raw.replace(/[\p{Pi}\p{Pf}\p{Ps}\p{Pe}\p{Po}`<>]+$/gu, '')).replace(/:\d+$/u, '');
    return { raw: host, canonical: domainToASCII(host) || host };
  };
  const candidates = new Map<string, { value: string; authority: boolean; terminated: boolean }>();
  const candidate = (value: string, authority: boolean, terminated: boolean) => {
    candidates.set(`${Number(authority)}${Number(terminated)}${value}`, { value, authority, terminated });
  };
  const authority = (value: string, explicit = true, terminated = false) => {
    const pieces = value.split(/[\t\n\r]+/u).filter(Boolean);
    if (explicit && publicHosts.has(hostOf(pieces.join(''), true, terminated).canonical)) {
      candidate(pieces.join(''), true, terminated);
      return;
    }
    for (const piece of pieces) candidate(piece, true, terminated);
    // Completed public origins at line ends are prose/source boundaries. Still
    // join incomplete authorities and explicit extra-label suffixes, while also
    // inspecting every separated piece (paths must not hide a following apex).
    if (pieces.length > 1 && (!publicHosts.has(hostOf(pieces[0]!, true, terminated).canonical) || pieces.slice(1).some((piece) => piece.startsWith('.')))) {
      candidate(pieces.join(''), true, terminated);
    }
  };
  // WHATWG special URLs ignore TAB/LF/CR even in their scheme, and accept
  // slash/backslash network paths. Normalize only those starts, never prose.
  const scheme = /h[\t\n\r]*t[\t\n\r]*t[\t\n\r]*p[\t\n\r]*(s?)[\t\n\r]*:/gu;
  // Plain text has no source syntax: scan the whole file as written and fully
  // decoded. In the written view a backslash is a URL slash, as a URL parser
  // reads it, so a written URL's path is consumed rather than re-read as
  // network-path authorities; the decoded view inspects those bytes again.
  for (const [view, written] of [[raw, true] as const, ...decoded.map((view) => [view, false] as const)]) {
    const urls = view.replace(scheme, 'http$1:');
    // An ASCII quote that a hostname byte does not follow closes the text
    // around a URL, so quoted URL lists stay separate. Leading and interior
    // quotes remain part of the host, as a URL parser reads them.
    const urlStart = written
      ? /(https?:[\t\n\r/\\]*|[/\\][\t\n\r]*[/\\][\t\n\r/\\]*)((?:["'`]|[^\p{Z}\v\f/\\?#"'`])?(?:[^\p{Z}\v\f/\\?#"'`]|["'`]+(?=[\p{L}\p{N}\p{M}._-]))*)([^\s"'`]*)/gu
      : /(https?:[\t\n\r/\\]*|[/\\][\t\n\r/\\]*)((?:["'`]|[^\p{Z}\v\f/\\?#"'`])?(?:[^\p{Z}\v\f/\\?#"'`]|["'`]+(?=[\p{L}\p{N}\p{M}._-]))*)()/gu;
    let bare = urls.replace(urlStart, (_whole: string, start: string, value: string, _path: string, offset: number) => {
      // A delimiter on a later line does not complete an authority at a line end.
      authority(written ? decodePercent(value) : value, start.startsWith('http') || start.replace(/[\t\n\r]/gu, '').length > 1,
        !/[\t\n\r]$/u.test(value) && /[/\\?#]/u.test(urls[offset + start.length + value.length] ?? ''));
      // Preserve a path boundary for a preceding bare hostname/route token.
      return start.startsWith('http') ? ' ' : start;
    });
    // A written escape or percent run separates words; it is never part of a
    // hostname. The decoded view reads what the run encodes.
    if (written) bare = bare.replace(/\\+(?:u\{[a-f0-9]{1,6}\}|u[a-f0-9]{4}|x[a-f0-9]{2}|[^\\])|%(?:25)*[a-f0-9]{2}/gu, ' ');
    // Bare hosts and route patterns retain every prefix (including '*' and '!').
    // Ordinary prose whitespace remains a boundary, unlike URL authority controls.
    for (const match of bare.matchAll(/(?:[^\s/\\?#:<>"'`]|(?<=[\p{L}\p{N}\p{M}._-])["'`]+(?=[\p{L}\p{N}\p{M}._-]))+/gu)) {
      candidate(match[0], false, /[/\\?#]/u.test(bare[match.index + match[0].length] ?? ''));
    }
  }
  const within = (kind: ReleaseRule['kind']) => policy.filter((rule) => rule.kind === kind)
    .map((rule) => new RegExp(`(?:^|[^\\p{L}\\p{N}\\p{M}_-])${rule.value.replaceAll('.', '\\.')}`, 'u'));
  const routes = within('route-host');
  const zones = within('zone');
  const matches: { rule: ReleaseIdentityRule; text: string }[] = [];
  for (const rule of policy) {
    const term = rule.value.toLowerCase();
    if (rule.kind === 'term' && [raw, ...decoded].some((view) => view.includes(term))) matches.push({ rule: 'term', text: term });
  }
  for (const { value, authority, terminated } of candidates.values()) {
    const { raw: host, canonical } = hostOf(value, authority, terminated);
    // Zone-containing suffix lookalikes are refused too. Only the complete
    // canonical public host is exempt, never a matching substring of a host.
    if (publicHosts.has(canonical)) continue;
    const hit = (pattern: RegExp) => pattern.test(host) || pattern.test(canonical);
    const rule = routes.some(hit) ? 'route-host' : zones.some(hit) ? 'zone' : undefined;
    if (rule) matches.push({ rule, text: host });
  }
  return matches;
}

function identityError(file: string, rule: ReleaseIdentityRule, policy: readonly ReleaseRule[]): ReleaseBoundaryError {
  // The diagnostic names the file and rule kind, never matched bytes. A path
  // that itself matches is replaced by a constant label.
  return new ReleaseBoundaryError('identity', identityMatches(file, policy).length ? 'packed member path' : file, rule);
}

export function assertReleaseText(text: string, file: string, policy: readonly ReleaseRule[] = managedReleasePolicy()): void {
  const [match] = identityMatches(text, policy);
  if (match) throw identityError(file, match.rule, policy);
}

/**
 * Apply the same boundary to every selected committed source byte and path.
 * Every allowance must match in each file it lists; paths get no allowance.
 */
export function assertReleaseSource(inventory: ReleaseInventory, policy: readonly ReleaseRule[], allowances: readonly ReleaseAllowance[] = []): void {
  validateAllowances(allowances, policy);
  const unused = new Set(allowances.flatMap((allowance, index) => allowance.files.map((file) => `${index}\0${file}`)));
  for (const [path, { bytes }] of inventory) {
    assertReleaseText(path, 'source member path', policy);
    for (const { rule, text } of identityMatches(Buffer.from(bytes).toString('utf8'), policy)) {
      const sha256 = sha256Of(text);
      const index = allowances.findIndex((allowance) => allowance.rule === rule && allowance.sha256 === sha256 && allowance.files.includes(path));
      if (index < 0) throw identityError(path, rule, policy);
      unused.delete(`${index}\0${path}`);
    }
  }
  for (const stale of unused) {
    const [index, file] = stale.split('\0') as [string, string];
    // A listed file outside the inventory was never scanned, so its name is not shown;
    // an inventory path has already passed the identity check above.
    throw new ReleaseBoundaryError('unused', inventory.has(file) ? file : WITHHELD, allowances[Number(index)]!.rule);
  }
}

function scannerFile(root: string, file: string): string {
  try { return readFileSync(join(root, file), 'utf8'); }
  catch { throw new ReleaseBoundaryError('scanner'); }
}

/** Require exactly the gitleaks release the installer pins; other releases ship other rules. */
function requireScanner(root: string): void {
  const pins = [...scannerFile(root, SCANNER_INSTALLER).matchAll(/^GITLEAKS_VERSION=(\d+\.\d+\.\d+)$/gmu)];
  if (pins.length !== 1) throw new ReleaseBoundaryError('scanner');
  const pin = pins[0]![1]!;
  const found = spawnSync('gitleaks', ['version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (found.error || found.status !== 0 || found.stdout.trim() !== pin) throw new ReleaseBoundaryError('scanner', pin);
}

// The repository's own token rule, copied from its config so the regex has one source.
function accessTokenRule(root: string) {
  const lines = scannerFile(root, '.gitleaks.toml').split('\n');
  const start = lines.findIndex((line, index) => line === '[[rules]]' && lines[index + 1] === 'id = "tokedex-access-token"');
  if (start < 0) throw new ReleaseBoundaryError('scanner');
  // The block ends at the next table header at any indentation, except its own allowlist.
  const end = lines.findIndex((line, index) => index > start && /^\s*\[/.test(line) && !/^\s*\[rules\.allowlist\]\s*$/.test(line));
  const block = lines.slice(start, end < 0 ? undefined : end);
  if (block.filter((line) => /^\s*id\s*=/.test(line)).length !== 1) throw new ReleaseBoundaryError('scanner');
  return block.join('\n').trim();
}

// gitleaks' default rules (vendored without their global path allowlist, so no
// file is skipped by name), plus a password-in-URL rule that gitleaks does not
// ship and the repository's access-token rule. No value is allowlisted.
// The canary rule has no keywords or entropy so gitleaks applies it everywhere; its
// random hex token cannot contain a default stopword.
function strictScannerConfig(root: string, canary: string) {
  let rules: string;
  try { rules = readFileSync(SCANNER_RULES, 'utf8'); }
  catch { throw new ReleaseBoundaryError('scanner'); }
  // Extending gitleaks' built-in config would bring its path allowlist back, and
  // extending any other file would load rules no review has seen. Keys before the
  // first table header are top-level, so only comments, blank lines and the title
  // and minVersion strings may be there; every table header is bare keys, none extend.
  // gitleaks reads keys case-insensitively, so these checks fold case.
  const global = rules.slice(rules.indexOf(GLOBAL_ALLOWLIST), rules.indexOf('[[rules]]'));
  const lines = rules.split('\n');
  const tables = lines.findIndex((line) => /^\s*\[/u.test(line));
  if (rules.split(GLOBAL_ALLOWLIST).length !== 2 || /^\s*(?:useDefault\b|paths\s*=)/imu.test(global) || /^\s*useDefault\b/imu.test(rules) || tables < 0
    || !lines.slice(0, tables).every((line) => /^(?:#[^\x00-\x08\x0a-\x1f\x7f]*|(?:title|minVersion) = "[\w .-]*")?$/u.test(line))
    || lines.some((line) => /^\s*\[/u.test(line) && !/^\s*\[\[?(?!extend\b)[\w-]+(?:\.[\w-]+)*\]\]?$/iu.test(line))) {
    throw new ReleaseBoundaryError('scanner');
  }
  return `${rules}

[[rules]]
id = "url-password"
description = "Password in a URL"
regex = '''[A-Za-z][A-Za-z0-9+.-]*://(?:\\$\\{[^}\\s]*\\}|[^\\s:/@'"\`]+):([^\\s/@'"\`]+)@'''
secretGroup = 1
entropy = 3.5

  [rules.allowlist]
  description = "A password that is only an environment-variable reference"
  regexes = ['''^\\$\\{[A-Za-z_][A-Za-z0-9_]*\\}$''']

[[rules]]
id = "${CANARY_RULE}"
description = "Release scan coverage canary"
regex = '''${canary}-[0-9]+'''

${accessTokenRule(root)}
`;
}

/**
 * Refuse a secret gitleaks finds in any release file, as written or in any
 * case-preserving decoded view. A name that matches `policy` is never shown.
 */
export function assertReleaseSecrets(files: ReleaseInventory, policy: readonly ReleaseRule[], root = REPOSITORY_ROOT): void {
  for (const file of files.keys()) {
    if (!file || file.startsWith('/') || file.split('/').some((part) => !part || part === '.' || part === '..')) throw new ReleaseBoundaryError('scan');
  }
  requireScanner(root);
  const canary = randomBytes(16).toString('hex');
  const config = strictScannerConfig(root, canary);
  const work = mkdtempSync(join(tmpdir(), 'release-secret-scan-'));
  try {
    const staged = new Map<string, string>();
    const pathCopies = new Set<string>();
    // Every staged copy ends with its own canary; a copy whose canary is not
    // reported was skipped (gitleaks sniffs content signatures at fixed offsets
    // as binary), which fails the scan. Semicolons keep a trailing empty
    // assignment from taking the canary as its value.
    const stage = (name: string, view: Buffer, file: string, prefix: boolean) => {
      mkdirSync(join(work, 'stage', posix.dirname(name)), { recursive: true });
      writeFileSync(join(work, 'stage', name), Buffer.concat([Buffer.from(prefix ? '\n' : ''), view, Buffer.from(`\n;${canary}-${staged.size};\n`)]));
      staged.set(name, file);
    };
    const views = (bytes: Uint8Array) => {
      const text = Buffer.from(bytes).toString('utf8');
      return [Buffer.from(bytes), ...[...new Set(DECODED_VIEWS.map((view) => decode(text, view, true)))].filter((view) => view !== text).map((view) => Buffer.from(view))];
    };
    // A file name can hold a secret too: the names are scanned as text, and a
    // finding in them withholds every name from the diagnostic.
    views(Buffer.from([...files.keys()].join('\n'))).forEach((view, index) => {
      stage(`paths/${index}`, view, WITHHELD, true);
      pathCopies.add(`paths/${index}`);
    });
    [...files].forEach(([file, { bytes }], number) => {
      // WOFF2 is shipped with the dashboard. Prefix its named copies too, so
      // MIME sniffing does not skip them; every byte, path rule and canary still runs.
      const font = file.endsWith('.woff2') && Buffer.from(bytes).subarray(0, 4).equals(Buffer.from('wOF2'));
      views(bytes).forEach((view, index) => {
        // Each view is scanned under an opaque name, and under its own name for
        // the default rules (Kubernetes YAML, Terraform, PHP, NuGet config and
        // PKCS#12) that match only on a path. A leading newline lets an opaque
        // copy of an ordinary file that starts with a binary signature be read.
        stage(`opaque/${index}/${number}`, view, file, true);
        stage(`named/${index}/${file}`, view, file, font);
      });
    });
    writeFileSync(join(work, 'strict.toml'), config);
    // An empty ignore directory keeps a staged .gitleaksignore from suppressing findings.
    mkdirSync(join(work, 'no-ignores'));
    const report = join(work, 'report.json');
    const scan = spawnSync('gitleaks', ['dir', '.', '--no-banner', '--redact', '--no-color', '--ignore-gitleaks-allow',
      '--gitleaks-ignore-path', join(work, 'no-ignores'), '--config', join(work, 'strict.toml'),
      '--report-format', 'json', '--report-path', report, '--exit-code', '1'], { cwd: join(work, 'stage'), stdio: 'ignore' });
    if (scan.error || (scan.status !== 0 && scan.status !== 1)) throw new ReleaseBoundaryError('scan');
    let findings: unknown;
    try { findings = JSON.parse(readFileSync(report, 'utf8')); }
    catch { throw new ReleaseBoundaryError('scan'); }
    // gitleaks exits 1 for any finding, the canaries included.
    if (!Array.isArray(findings) || (scan.status === 1) !== (findings.length > 0)) throw new ReleaseBoundaryError('scan');
    // Only the rule and the staged path are read; matches never leave the report.
    const reported = findings.map((finding: { File?: unknown; RuleID?: unknown }) => {
      const name = typeof finding.File === 'string' ? finding.File.replace(/^\.\//u, '') : '';
      if (!staged.has(name) || typeof finding.RuleID !== 'string' || !/^[a-z0-9][a-z0-9-]*$/u.test(finding.RuleID)) throw new ReleaseBoundaryError('scan');
      return { name, rule: finding.RuleID };
    });
    const seen = new Set(reported.filter(({ rule }) => rule === CANARY_RULE).map(({ name }) => name));
    if (seen.size !== staged.size || [...staged.keys()].some((name) => !seen.has(name))) throw new ReleaseBoundaryError('scan');
    const located = reported.filter(({ rule }) => rule !== CANARY_RULE)
      .map(({ name, rule }) => ({ file: staged.get(name)!, rule, path: pathCopies.has(name) }))
      .sort((left, right) => left.file.localeCompare(right.file) || left.rule.localeCompare(right.rule));
    // The identity scan has not judged these names yet; one that holds a managed identity is withheld.
    const shown = (file: string) => identityMatches(file, policy).length ? WITHHELD : file;
    if (located.length) throw new ReleaseBoundaryError('secret', located.some(({ path }) => path) ? WITHHELD : shown(located[0]!.file), located[0]!.rule);
    // Only now is every name known to hold no secret.
    for (const file of files.keys()) {
      // gitleaks reads a scanned tree's .gitleaksignore, which would suppress findings.
      if (posix.basename(file) === '.gitleaksignore') throw new ReleaseBoundaryError('suppression', shown(file));
    }
  } finally { rmSync(work, { recursive: true, force: true }); }
}

/** Scan the complete extracted tarball, never a checkout or installed dependency tree. */
export function assertReleasePackage(root: string, policy: readonly ReleaseRule[] = managedReleasePolicy()): void {
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    // On POSIX a backslash can be an actual member byte, including evidence of
    // an escaped identity. Normalize only the native filesystem separator.
    const path = relative(root, file).split(sep).join('/');
    assertReleaseText(path, 'packed member path', policy);
    const text = readFileSync(file, 'utf8');
    assertReleaseText(text, path, policy);
    // Prose and examples may name the gateway. Runtime, declarations and maps
    // remain a separate dependency boundary from the identity scan.
    const runtime = path === 'bin.mjs' || (path.startsWith('dist/') && /\.(?:[cm]?js|[cm]?ts)(?:\.map)?$/u.test(path));
    let gatewayDependency = false;
    if (path === 'package.json') {
      const manifest = JSON.parse(text) as Record<string, Record<string, unknown> | undefined>;
      gatewayDependency = ['dependencies', 'optionalDependencies', 'peerDependencies'].some((key) =>
        Object.hasOwn(manifest[key] ?? {}, '@tokedex/gateway'));
    }
    if (gatewayDependency || (runtime && /@tokedex\/gateway|(?:\.\.\/)+gateway\/|packages\/gateway\//u.test(text))) {
      throw new ReleaseBoundaryError('gateway', path);
    }
  }
}

/** Pack the unchanged package directory and check the actual extracted npm payload. */
export function assertPackedRelease(directory: string, destination: string, policy: readonly ReleaseRule[] = managedReleasePolicy()): string {
  mkdirSync(destination, { recursive: true });
  // pnpm pack runs prepack/prepare/postpack, not prepublishOnly; no lifecycle bypass.
  // An outer npm publish --dry-run must still create the local tarball to scan.
  const packed = spawnSync('pnpm', ['pack', '--pack-destination', destination], { cwd: directory, encoding: 'utf8',
    env: { ...process.env, npm_config_dry_run: 'false', NPM_CONFIG_DRY_RUN: 'false' } });
  if (packed.status !== 0) throw new ReleaseBoundaryError('packing');
  const tarballs = readdirSync(destination).filter((file) => file.endsWith('.tgz'));
  if (tarballs.length !== 1) throw new ReleaseBoundaryError('packing');
  return assertExtractedRelease(join(destination, tarballs[0]!), destination, policy);
}

/** Check the tagged archive prepared by the npm release workflow. */
export function assertReleaseArchive(archive: string): void {
  const temporary = mkdtempSync(join(tmpdir(), 'cli-release-check-'));
  try { assertExtractedRelease(archive, temporary, managedReleasePolicy()); }
  finally { rmSync(temporary, { recursive: true, force: true }); }
}

function assertExtractedRelease(archive: string, destination: string, policy: readonly ReleaseRule[]): string {
  const extracted = spawnSync('tar', ['-xzf', archive, '-C', destination], { encoding: 'utf8' });
  if (extracted.status !== 0) throw new ReleaseBoundaryError('extraction');
  const root = join(destination, 'package');
  for (const file of ['package.json', 'bin.mjs', 'dist/bin.js', 'dist/main.js', 'dist/main.d.ts', 'generated/guide.json']) {
    if (!existsSync(join(root, file))) throw new ReleaseBoundaryError('missing', file);
  }
  const members = new Map<string, { bytes: Buffer }>();
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    members.set(relative(root, file).split(sep).join('/'), { bytes: readFileSync(file) });
  }
  // The secret scan judges every member name before a diagnostic below can show one.
  assertReleaseSecrets(members, policy);
  assertReleasePackage(root, policy);
  return root;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const temporary = mkdtempSync(join(tmpdir(), 'cli-release-check-'));
  try {
    if (process.argv.length !== 2) throw new Error('CLI release scan takes no arguments.');
    assertPackedRelease(fileURLToPath(new URL('../', import.meta.url)), temporary);
  } catch (error) {
    // Lifecycle tools can echo their errors; never forward packed bytes or inventory.
    console.error(error instanceof ReleaseBoundaryError ? error.message : 'CLI release scan failed: invalid package or unavailable authority.');
    process.exitCode = 1;
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}
