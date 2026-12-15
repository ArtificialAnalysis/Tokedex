// Builds the machine-readable data files the docs site consumes. The test
// beside it (export-docs-data.test.ts) holds every committed copy to this
// output as a file snapshot, and `pnpm export:docs-data` (from typescript/)
// rewrites them:
//
//   → ../docs-website/src/data/errors.json         (wire error codes)
//   → ../docs-website/src/data/sdk-errors.json     (SDK RouterError ids)
//   → ../docs-website/src/data/model-catalog.json  (providers + AA model data)
//
// Both are committed; the docs raw-md generator copies them through to
// /errors.json and /catalog.json.
//
// errors.json — every code compiled inference answers with, from the
// engine's public error registry (packages/engine/src/public-errors.ts).
//
// sdk-errors.json — the SDK's RouterError ids, from the core subkind arrays
// (packages/core/src/errors.ts) and core `isRetryable`, merged with the
// hand-authored cause/fix text in docs-website/content/_data/error-fixes.json
// (writer-owned).
//
// model-catalog.json contains reviewed gateway groups and model metadata,
// plus the independent direct SDK provider factory declarations.
//
// Drift gates (the build THROWS, listing offenders):
//   sdk-errors.json:
//     - a live error id with no fixes entry           → catalog ships holes
//     - a fixes key matching no live error id          → stale docs text
//     - a fixes entry missing cause or fix             → half-written entry
//   model-catalog.json:
//     - a provider whose SDK factory *_CAPABILITIES disagree with its gateway
//       descriptor `defaultCapabilities`                → capability drift
//
// Output is deliberately timestamp-free so re-runs are diff-clean.
//
// The example models also generate the examples' and the dashboard's model
// modules and follow a changed id through the READMEs' fenced code.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PUBLIC_ERROR_CODES, PUBLIC_ERRORS } from '../packages/engine/src/public-errors.js';
import {
  PROVIDER_ERROR_SUBKINDS,
  NETWORK_ERROR_SUBKINDS,
  CONFIGURATION_ERROR_SUBKINDS,
  TOOL_EXECUTION_ERROR_SUBKINDS,
  STRUCTURED_OUTPUT_ERROR_SUBKINDS,
  DOCUMENT_INPUT_ERROR_SUBKINDS,
  type RouterErrorData,
} from '../packages/core/src/errors.js';
import { isRetryable } from '../packages/core/src/internal/retry.js';
import { PROVIDER_KINDS, type GatewayProviderKind } from '../packages/engine/src/config/provider-kinds.js';
import { PROVIDER_DESCRIPTORS } from '../packages/engine/src/resolve/provider-descriptors.js';
import { getModelMetadataSnapshot } from '../packages/provider-runtime-assets/src/model-metadata.js';
import { getCompiledProviderConfiguration } from '../packages/provider-runtime-assets/src/compiled-runtime-authority.js';
import { getInstalledRouterPlan } from '../packages/provider-runtime-assets/src/trusted-composition.js';
const MODEL_METADATA_SNAPSHOT = getModelMetadataSnapshot();
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { OPENAI_CAPABILITIES } from '../packages/providers/openai/src/client.js';
import { ANTHROPIC_CAPABILITIES } from '../packages/providers/anthropic/src/client.js';
import { GOOGLE_CAPABILITIES } from '../packages/providers/google/src/client.js';
import {
  OPENAI_COMPATIBLE_BASE_CAPABILITIES,
  LOCAL_LLM_DECLARATIVE_CAPABILITIES,
} from '../packages/providers/openai-compatible/src/openai-compatible.js';
import type { ProviderCapability } from '../packages/core/src/provider-utils/capabilities.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
/** The guide every wire code's `docsPath` leads to. */
const WIRE_ERRORS_PAGE = '/gateway/errors-and-limits';
const FIXES_PATH = path.join(ROOT, 'docs-website', 'content', '_data', 'error-fixes.json');
const OUT_DIR = path.join(ROOT, 'docs-website', 'src', 'data');
const OUT_PATH = path.join(OUT_DIR, 'errors.json');
const SDK_OUT_PATH = path.join(OUT_DIR, 'sdk-errors.json');
const CATALOG_OUT_PATH = path.join(OUT_DIR, 'model-catalog.json');

/** A drift gate's failure: what drifted, each offender, and how to fix it. */
function fail(title: string, offenders: ReadonlyArray<string>, hint?: string): never {
  throw new Error([`[export-docs-data] FAIL — ${title}`, ...offenders.map((offender) => `  - ${offender}`), ...(hint ? [hint] : [])].join('\n'));
}

/** One generated file: its absolute path and its exact content. */
export interface DocsDataFile {
  readonly path: string;
  readonly content: string;
}

interface Fix {
  readonly cause?: string;
  readonly fix?: string;
  readonly docsPath?: string;
}

interface SdkCatalogEntry {
  id: string;
  layer: 'sdk';
  kind: string;
  subkind?: string;
  retryable: boolean;
  cause: string;
  fix: string;
  docsPath?: string;
}

// Minimal RouterErrorData per (kind, subkind) so retryability comes from the
// real `isRetryable`, not a re-encoded copy of its rules.
function sdkErrorData(kind: RouterErrorData['kind'], subkind?: string): RouterErrorData {
  switch (kind) {
    case 'Provider':
      return {
        kind,
        subkind: subkind as (typeof PROVIDER_ERROR_SUBKINDS)[number],
        provider: 'openai',
        model: 'x',
        message: '',
      };
    case 'Network':
      return {
        kind,
        subkind: subkind as (typeof NETWORK_ERROR_SUBKINDS)[number],
        provider: 'openai',
        model: 'x',
        message: '',
      };
    case 'Configuration':
      return { kind, subkind: subkind as (typeof CONFIGURATION_ERROR_SUBKINDS)[number], message: '' };
    case 'AllRoutesFailed':
      return { kind, attempts: [], message: '' };
    case 'ToolExecution':
      return {
        kind,
        subkind: subkind as (typeof TOOL_EXECUTION_ERROR_SUBKINDS)[number],
        toolName: 'x',
        toolCallId: 'x',
        message: '',
      };
    case 'StructuredOutput':
      return {
        kind,
        subkind: subkind as (typeof STRUCTURED_OUTPUT_ERROR_SUBKINDS)[number],
        message: '',
      };
    case 'DocumentInput':
      return {
        kind,
        subkind: subkind as (typeof DOCUMENT_INPUT_ERROR_SUBKINDS)[number],
        reason: 'unreachable',
        message: '',
      };
  }
}

// ── model catalog ───────────────────────────────────────────────────────────
// Assemble provider documentation from runtime descriptors and SDK metadata.

interface CatalogProvider {
  // id === kind today (the descriptor registry will let one kind back many
  // hosts, at which point id diverges); both emitted so consumers can migrate.
  id: GatewayProviderKind;
  kind: GatewayProviderKind;
  displayName: string;
  // The wire⇄IR codec this kind rides, keyed by protocol not provider (the
  // openai-chat codec serves both openai and openai-compatible).
  codecFamily: 'openai-chat' | 'anthropic' | 'gemini';
  // The published npm package whose factory instantiates this kind.
  sdkPackage: string;
  // Engine providerOptions slot the translator reads / gateway merges params on.
  providerSlot: string;
  auth: {
    required: boolean;
    envVar: string; // default env-var NAME (never a secret value)
    envVarAliases?: ReadonlyArray<string>; // additional accepted NAMES (google)
  };
  baseUrlRequired: boolean;
  apiKeyUrl?: string;
  // The capability set this kind's SDK factory actually advertises — the
  // honesty source of truth. For openai-compatible this is the always-on base;
  // operators widen per model from `optInCapabilities`.
  capabilities: ReadonlyArray<ProviderCapability>;
  // openai-compatible only: the declarative capabilities an operator may opt
  // into per model beyond the always-on base.
  optInCapabilities?: ReadonlyArray<ProviderCapability>;
}

// Per-kind facts that are NOT on the gateway descriptor: which codec family the
// kind rides, which npm package publishes its factory, and the factory's own
// declared capability set (*_CAPABILITIES). Keyed by GatewayProviderKind so
// adding a kind to PROVIDER_KINDS is compiler-forced to add an entry here —
// same drift guard the descriptor registry uses.
interface ProviderSdkMeta {
  readonly codecFamily: CatalogProvider['codecFamily'];
  readonly sdkPackage: string;
  readonly sdkCapabilities: ReadonlyArray<ProviderCapability>;
  readonly optInCapabilities?: ReadonlyArray<ProviderCapability>;
  /**
   * Capabilities the SDK factory honestly declares but the gateway descriptor
   * DELIBERATELY leaves out of its conservative kind defaults. Each entry here
   * is a documented decision, not tolerated drift — the gate below asserts the
   * descriptor equals (sdkCapabilities − this list) exactly, so an UNdeclared
   * divergence on either side still fails the build.
   */
  readonly conservativelyOmittedFromGatewayDefaults?: ReadonlyArray<ProviderCapability>;
}

const PROVIDER_SDK_META: Readonly<Record<GatewayProviderKind, ProviderSdkMeta>> = {
  openai: {
    codecFamily: 'openai-chat',
    sdkPackage: '@tokedex/openai',
    sdkCapabilities: OPENAI_CAPABILITIES,
    // The SDK client honestly supports `reasoning` (o-series / gpt-5 family),
    // but the gateway's DEFAULT hosted-OpenAI family is gpt-4o, which is not a
    // reasoning model — so the descriptor's conservative default omits it and
    // the reasoning gate strips-or-400s a bound `reasoning_effort` instead of
    // leaking OpenAI's opaque 400. See the intent comment on the descriptor
    // (resolve/provider-descriptors.ts, openai.defaultCapabilities).
    conservativelyOmittedFromGatewayDefaults: ['reasoning'],
  },
  anthropic: { codecFamily: 'anthropic', sdkPackage: '@tokedex/anthropic', sdkCapabilities: ANTHROPIC_CAPABILITIES },
  google: { codecFamily: 'gemini', sdkPackage: '@tokedex/google', sdkCapabilities: GOOGLE_CAPABILITIES },
  'openai-compatible': {
    codecFamily: 'openai-chat',
    sdkPackage: '@tokedex/openai-compatible',
    sdkCapabilities: OPENAI_COMPATIBLE_BASE_CAPABILITIES,
    optInCapabilities: LOCAL_LLM_DECLARATIVE_CAPABILITIES,
  },
};

// Order-insensitive equality — the SDK factory arrays and the descriptor's
// defaultCapabilities are the same set but not always the same order (google
// lists vision/reasoning in the opposite order).
function sameCapabilitySet(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) return false;
  const bs = new Set(b);
  return a.every((x) => bs.has(x));
}

function buildModelCatalog() {
  // Drift gate: each kind's gateway descriptor `defaultCapabilities` must equal
  // the SDK factory *_CAPABILITIES minus that kind's DECLARED conservative
  // omissions (`conservativelyOmittedFromGatewayDefaults`) — exactly, as a set.
  // The proposal flags these as hand-mirrored in four places (§1); this fails
  // the build the moment the two we can see disagree in any UNdeclared way,
  // rather than shipping a catalog that lies. (The original gate demanded raw
  // equality; that premise went stale when the reasoning gate deliberately
  // narrowed openai's kind default, and the disabled typescript workflow hid
  // the failure — declared omissions make the divergence intentional and
  // auditable instead of loosening the check.)
  const capDrift = PROVIDER_KINDS.filter((kind) => {
    const meta = PROVIDER_SDK_META[kind];
    const omitted = new Set<string>(meta.conservativelyOmittedFromGatewayDefaults ?? []);
    const expected = meta.sdkCapabilities.filter((c) => !omitted.has(c));
    return !sameCapabilitySet(expected, PROVIDER_DESCRIPTORS[kind].defaultCapabilities);
  }).map((kind) => {
    const meta = PROVIDER_SDK_META[kind];
    const sdk = [...meta.sdkCapabilities].sort().join(', ');
    const desc = [...PROVIDER_DESCRIPTORS[kind].defaultCapabilities].sort().join(', ');
    const omitted = [...(meta.conservativelyOmittedFromGatewayDefaults ?? [])].sort().join(', ');
    return `${kind}: SDK factory [${sdk}] minus declared omissions [${omitted}] vs gateway descriptor [${desc}]`;
  });
  if (capDrift.length) {
    fail('provider capability declarations have drifted:', capDrift, 'Reconcile the provider factory *_CAPABILITIES with resolve/provider-descriptors.ts, then re-run.');
  }

  const providers: CatalogProvider[] = PROVIDER_KINDS.map((kind) => {
    const d = PROVIDER_DESCRIPTORS[kind];
    const meta = PROVIDER_SDK_META[kind];
    return {
      id: kind,
      kind,
      displayName: d.displayName,
      codecFamily: meta.codecFamily,
      sdkPackage: meta.sdkPackage,
      providerSlot: d.providerSlot,
      auth: {
        required: d.apiKeyRequired,
        envVar: d.defaultEnvVar,
        ...(d.defaultEnvVarAliases ? { envVarAliases: [...d.defaultEnvVarAliases] } : {}),
      },
      baseUrlRequired: d.baseUrlRequired,
      ...(d.apiKeyUrl ? { apiKeyUrl: d.apiKeyUrl } : {}),
      capabilities: [...meta.sdkCapabilities],
      ...(meta.optInCapabilities ? { optInCapabilities: [...meta.optInCapabilities] } : {}),

    };
  });

  const publicModelIds = preferredPublicModelIds(COMPILED_PROVIDER_CONFIGURATION.deploymentGroups);
  const models = [...MODEL_METADATA_SNAPSHOT.models].sort((a, b) => a.modelId.localeCompare(b.modelId)).map(({ modelId, ...rest }) => {
    const publicModelId = publicModelIds.get(modelId);
    return { modelId, ...(publicModelId === undefined ? {} : { publicModelId }), ...rest };
  });

  return { providers, models };
}

/**
 * The model ID to show for each catalogue model: of the IDs its enabled, listed Groups answer, the one with the
 * most deployments, and on a tie the first in the groups' order. A model with no such Group has none.
 */
export function preferredPublicModelIds(groups: ReadonlyArray<{
  readonly canonicalModelId: string; readonly publicModelId: string; readonly deploymentIds: ReadonlyArray<string>;
  readonly enabled: boolean; readonly addressable?: false | undefined; readonly discovery: { readonly listed: boolean };
}>): ReadonlyMap<string, string> {
  const deployments = new Map<string, Map<string, Set<string>>>();
  for (const group of groups) {
    if (!group.enabled || !group.discovery.listed || group.addressable === false) continue;
    const ids = deployments.get(group.canonicalModelId) ?? new Map<string, Set<string>>();
    deployments.set(group.canonicalModelId, ids);
    const served = ids.get(group.publicModelId) ?? new Set<string>();
    ids.set(group.publicModelId, served);
    for (const deploymentId of group.deploymentIds) served.add(deploymentId);
  }
  return new Map([...deployments].map(([modelId, ids]) => [modelId, [...ids].reduce((best, next) => (next[1].size > best[1].size ? next : best))[0]]));
}

// ── example models ──────────────────────────────────────────────────────────
// The models router-facing samples call: the default router, one model per
// maker, and the dashboard's coding-agent defaults. They are chosen by catalogue identity, not public id, so a public id
// rename reaches every sample when this export reruns. Docs pages read them as
// `{{models.<key>}}` (docs-website/src/lib/example-models.mjs), the examples
// and the dashboard import generated modules, and the READMEs' code blocks are
// rewritten.
const EXAMPLE_MODEL_SELECTION = {
  router: { modelGroupId: 'aa-cost-per-task' },
  openai: { canonicalModelId: 'aa-release:gpt-6-luna' },
  anthropic: { canonicalModelId: 'aa-release:claude-haiku-5-5' },
  google: { canonicalModelId: 'aa-release:gemini-3-5-flash-lite' },
  codex: { canonicalModelId: 'aa-release:gpt-6-1-sol', maker: 'openai' },
  claudeCode: { canonicalModelId: 'aa-release:claude-opus-5-5', maker: 'anthropic' },
} as const;
type ExampleModels = Record<keyof typeof EXAMPLE_MODEL_SELECTION, string>;
/** The client APIs every example model serves, since samples call each one on all of them. */
const EXAMPLE_DIALECTS = ['openai.responses', 'openai.chat-completions', 'anthropic.messages'];
const EXAMPLE_MODELS_PATH = path.join(OUT_DIR, 'example-models.json');
const MODULE_PATHS = ['typescript/examples/models.ts', 'typescript/packages/gateway-dashboard/src/example-models.generated.ts'].map((file) => path.join(ROOT, file));
/** Published READMEs, which no build expands; their fenced code follows a changed value. */
const README_PATHS = ['README.md', 'typescript/examples/README.md', 'typescript/packages/gateway/README.md', 'typescript/packages/sdk/README.md']
  .map((file) => path.join(ROOT, file));

function buildExampleModels(): ExampleModels {
  const { compiled } = JSON.parse(readFileSync(path.join(ROOT, 'typescript/catalogue/production/expected/compiled.v1.json'), 'utf8')) as {
    compiled: {
      deploymentGroups: Array<{ canonicalModelId: string; publicModelId: string; clientDialectId: string; enabled: boolean; addressable?: false; discovery: { listed: boolean } }>;
    };
  };
  const problems: string[] = [];
  const routers = getInstalledRouterPlan().modelGroups;
  const resolved = Object.fromEntries(Object.entries(EXAMPLE_MODEL_SELECTION).map(([key, selection]) => {
    if ('modelGroupId' in selection) {
      const group = routers.find((candidate) => candidate.modelGroupId === selection.modelGroupId);
      const missing = EXAMPLE_DIALECTS.filter((dialect) => !group?.clientDialects.some((entry) => entry.clientDialectId === dialect));
      if (group === undefined || !group.enabled || !group.discovery.listed || !group.publicModelId.startsWith('aa/') || missing.length > 0) {
        problems.push(`${key}: ${selection.modelGroupId} must be an enabled, listed aa/ model group on ${EXAMPLE_DIALECTS.join(', ')}; missing [${missing.join(', ')}]`);
      }
      return [key, group?.publicModelId ?? ''];
    }
    const maker = 'maker' in selection ? selection.maker : key;
    const groups = compiled.deploymentGroups.filter((group) => group.canonicalModelId === selection.canonicalModelId
      && group.addressable !== false && group.enabled && group.discovery.listed);
    const ids = [...new Set(groups.map((group) => group.publicModelId))];
    const missing = EXAMPLE_DIALECTS.filter((dialect) => !groups.some((group) => group.clientDialectId === dialect));
    if (ids.length !== 1 || !ids[0]!.startsWith(`${maker}/`) || missing.length > 0) {
      problems.push(`${key}: ${selection.canonicalModelId} must be one listed ${maker}/ public id on ${EXAMPLE_DIALECTS.join(', ')}; found [${ids.join(', ')}], missing [${missing.join(', ')}]`);
    }
    return [key, ids[0] ?? ''];
  })) as ExampleModels;
  if (problems.length) {
    fail('an example model is not in the compiled catalogue:', problems, 'Choose another model in EXAMPLE_MODEL_SELECTION, then re-run.');
  }
  return resolved;
}

/** Replace the whole id `from` with `to` inside fenced code blocks only; prose may name a model for its own reasons. */
function rewriteFencedCode(text: string, from: string, to: string): string {
  const id = new RegExp(`(?<![\\w./-])${from.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![\\w./-])`, 'gu');
  let fence: string | undefined;
  return text.split('\n').map((line) => {
    const marker = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence === undefined) {
      if (marker !== undefined) fence = marker;
      return line;
    }
    if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) {
      fence = undefined;
      return line;
    }
    return line.replace(id, to);
  }).join('\n');
}

/** The example-model files, and each README whose fenced code names a model id that changed since the committed example-models.json. */
function exampleModelFiles(models: ExampleModels): DocsDataFile[] {
  let previous: Partial<ExampleModels> = {};
  try {
    previous = (JSON.parse(readFileSync(EXAMPLE_MODELS_PATH, 'utf8')) as { models: ExampleModels }).models;
  } catch {
    // First export: nothing to carry the READMEs from.
  }
  const changed = Object.entries(models).filter(([key, id]) => previous[key as keyof ExampleModels] !== undefined && previous[key as keyof ExampleModels] !== id);
  const files: DocsDataFile[] = README_PATHS.map((file) => ({
    path: file,
    content: changed.reduce((text, [key, id]) => rewriteFencedCode(text, previous[key as keyof ExampleModels]!, id), readFileSync(file, 'utf8')),
  }));
  files.push({
    path: EXAMPLE_MODELS_PATH,
    content: JSON.stringify({
      note: 'Generated by typescript/scripts/export-docs-data.ts from the compiled catalogue — do not edit by hand. The models router-facing samples call; docs pages write {{models.<key>}}.',
      models,
    }, null, 2) + '\n',
  });
  const entries = Object.entries(models).map(([key, id]) => `  ${key}: '${id}',`);
  for (const file of MODULE_PATHS) {
    files.push({
      path: file,
      content: [
        '// Generated by typescript/scripts/export-docs-data.ts from the compiled catalogue; do not edit by hand.',
        '/** The models router-facing samples call: the default router, one model per maker, and the coding-agent defaults. */',
        `export const ${file.includes('/examples/') ? 'MODELS' : 'EXAMPLE_MODELS'} = {`, ...entries, '} as const;', '',
      ].join('\n'),
    });
  }
  return files;
}

/** Every generated docs-data file, by absolute path, once the drift gates pass. */
export function docsDataFiles(): DocsDataFile[] {
  const fixesRaw = readFileSync(FIXES_PATH, 'utf8');
  const fixes: Record<string, Fix> = JSON.parse(fixesRaw);

  // JSON.parse keeps the LAST duplicate key silently — two writers adding the
  // same id would merge to whichever is last with no drift-gate signal. Entry
  // values are objects, so top-level ids are exactly the keys followed by "{".
  const seenKeys = new Set<string>();
  const dupKeys = new Set<string>();
  for (const m of fixesRaw.matchAll(/"((?:[^"\\]|\\.)+)"\s*:\s*\{/g)) {
    if (seenKeys.has(m[1]!)) dupKeys.add(m[1]!);
    seenKeys.add(m[1]!);
  }
  if (dupKeys.size) {
    fail(`duplicate keys in ${path.relative(ROOT, FIXES_PATH)}: ${[...dupKeys].join(', ')}`, []);
  }

  const wire = PUBLIC_ERROR_CODES.map((code) => {
    const entry = PUBLIC_ERRORS[code];
    return {
      id: code,
      layer: 'wire',
      wireCode: code,
      httpStatus: entry.status,
      hosts: entry.hosts,
      openAiType: entry.openAiType,
      anthropicType: entry.anthropicType,
      googleStatus: entry.googleStatus,
      retryable: entry.retryable,
      cause: entry.message,
      fix: entry.fix,
      docsPath: WIRE_ERRORS_PAGE,
    };
  });

  const entries: SdkCatalogEntry[] = [];

  const sdkIds: Array<{ kind: RouterErrorData['kind']; subkind?: string }> = [
    ...PROVIDER_ERROR_SUBKINDS.map((s) => ({ kind: 'Provider' as const, subkind: s })),
    ...NETWORK_ERROR_SUBKINDS.map((s) => ({ kind: 'Network' as const, subkind: s })),
    ...CONFIGURATION_ERROR_SUBKINDS.map((s) => ({ kind: 'Configuration' as const, subkind: s })),
    { kind: 'AllRoutesFailed' as const },
    ...TOOL_EXECUTION_ERROR_SUBKINDS.map((s) => ({ kind: 'ToolExecution' as const, subkind: s })),
    ...STRUCTURED_OUTPUT_ERROR_SUBKINDS.map((s) => ({ kind: 'StructuredOutput' as const, subkind: s })),
    ...DOCUMENT_INPUT_ERROR_SUBKINDS.map((s) => ({ kind: 'DocumentInput' as const, subkind: s })),
  ];

  for (const { kind, subkind } of sdkIds) {
    entries.push({
      id: subkind ? `${kind}.${subkind}` : kind,
      layer: 'sdk',
      kind,
      ...(subkind ? { subkind } : {}),
      retryable: isRetryable(sdkErrorData(kind, subkind)),
      cause: '',
      fix: '',
    });
  }

  // ── drift gate ────────────────────────────────────────────────────────────
  const liveIds = new Set(entries.map((e) => e.id));
  const missing = entries.filter((e) => !(e.id in fixes)).map((e) => e.id);
  const stale = Object.keys(fixes).filter((k) => !liveIds.has(k));
  const incomplete = Object.entries(fixes)
    .filter(([k, f]) => liveIds.has(k) && (!f.cause?.trim() || !f.fix?.trim()))
    .map(([k]) => k);

  const problems: string[] = [];
  if (missing.length) problems.push(`error ids with NO fixes entry: ${missing.join(', ')}`);
  if (stale.length) problems.push(`fixes keys matching NO live error id: ${stale.join(', ')}`);
  if (incomplete.length) problems.push(`fixes entries missing cause/fix text: ${incomplete.join(', ')}`);
  if (problems.length) {
    fail('sdk-errors.json and error-fixes.json have drifted:', problems, `Fix ${path.relative(ROOT, FIXES_PATH)} (writer-owned) or the error tables, then re-run.`);
  }

  for (const entry of entries) {
    const fix = fixes[entry.id]!;
    entry.cause = fix.cause!.trim();
    entry.fix = fix.fix!.trim();
    if (fix.docsPath) entry.docsPath = fix.docsPath;
  }

  const catalog = {
    note:
      'Generated by typescript/scripts/export-docs-data.ts — do not edit by hand. ' +
      'Every code compiled inference answers with, from the engine public error registry ' +
      '(packages/engine/src/public-errors.ts). SDK RouterError ids are in sdk-errors.json.',
    errors: wire,
  };
  const sdkCatalog = {
    note:
      'Generated by typescript/scripts/export-docs-data.ts — do not edit by hand. ' +
      'Sources: core/src/errors.ts subkind arrays + isRetryable, ' +
      'and the hand-authored docs-website/content/_data/error-fixes.json.',
    errors: entries,
  };

  const { providers, models } = buildModelCatalog();
  const modelCatalog = {
    note: 'Generated from reviewed compiled authority and model metadata, plus the SDK provider descriptors that caller-routed createRouter uses. Routes a caller supplies to createRouter remain independent of compiled authority.',
    authorityDigest: COMPILED_PROVIDER_CONFIGURATION.contentDigest,
    metadataDigest: MODEL_METADATA_SNAPSHOT.contentDigest,
    deploymentGroups: COMPILED_PROVIDER_CONFIGURATION.deploymentGroups.map((group) => ({
      groupId: group.groupId, publicModelId: group.publicModelId, clientDialectId: group.clientDialectId,
      enabled: group.enabled, listed: group.discovery.listed, deploymentIds: group.deploymentIds,
    })),
    modelGroups: getInstalledRouterPlan().modelGroups.map((group) => ({
      // A model group serves several client dialects (`clientDialects`); its
      // entry here names none.
      modelGroupId: group.modelGroupId, publicModelId: group.publicModelId,
      enabled: group.enabled, listed: group.discovery.listed,
    })),
    // The docs show each Endpoint's list price; its dated schedule stays in the catalogue.
    endpoints: MODEL_METADATA_SNAPSHOT.endpoints.map(({ endpointId, prices, sources }) => ({ endpointId, prices, sources })),
    // The single TypeScript SDK entrypoint (typescript/packages/sdk).
    // Per-provider `sdkPackage` values remain the composable packages it re-exports.
    sdkEntrypoint: 'tokedex',
    providerOnboarding: {
      nativeMinimumProof: {
        listCommand: 'pnpm --silent catalogue:live list --provider <provider> --as-of <UTC timestamp>',
        selection: 'Missing or expired routable native basic cells. Use --include-gaps true only for gap diagnostics, not capture selection; explicitly selected gaps are refused. Internal member projection is not evidence of natural public routing.',
        captureCommand: 'pnpm --silent catalogue:live capture --authorize actual-live-local --selection <selection.json> --pending <private-directory> --run <run-id>',
        prerequisites: ['Explicit local live authorization', 'AA_ROUTER_SPEND_LEDGER', 'AA_ROUTER_SPEND_STOP_USD', 'Provider recorder credentials'],
        finalizeCommand: 'pnpm --silent catalogue:live finalize --attest human-reviewed-redacted --pending <private-directory> --reviewer <reviewer> --reviewed-at <UTC timestamp>',
        review: 'Inspect redacted receipts, then explicitly finalize and commit reports and receipts before evaluating catalogue changes. Never promote mock captures.',
      },
    },
    providers,
    models,
  };

  return [
    ...exampleModelFiles(buildExampleModels()),
    { path: OUT_PATH, content: JSON.stringify(catalog, null, 2) + '\n' },
    { path: SDK_OUT_PATH, content: JSON.stringify(sdkCatalog, null, 2) + '\n' },
    { path: CATALOG_OUT_PATH, content: JSON.stringify(modelCatalog, null, 2) + '\n' },
  ];
}

/** The repository root, which `docsDataFiles` paths are under. */
export const REPOSITORY_ROOT = ROOT;
