import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { getCompiledProviderConfiguration, validateCompiledAuthority } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { createPostSdkOfflinePublicTextStreamInventoryV2 } from './post-sdk/offline-public-text-stream-inventory-v2.js';
import { createPostSdkArtifactRichRepresentativesV2, createPostSdkArtifactTextStreamRepresentativesV2 } from './post-sdk/artifact-representatives-v2.js';
import type { PostSdkOfflinePublicTextStreamCellV2 } from './post-sdk/offline-public-text-stream-inventory-v2.js';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, relative, isAbsolute, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deepFreeze } from './framework/deep-freeze.js';

/**
 * The report is deliberately requirements-first.  A missing public
 * exposure remains a row in the output; it is never filtered away by the
 * current compiled catalogue.
 */
export const SCOREBOARD_DIALECTS = ['openai.chat-completions', 'openai.responses', 'anthropic.messages'] as const;
export const SCOREBOARD_PROVIDER_FAMILIES = ['openai', 'anthropic', 'google'] as const;
export const SCOREBOARD_FEATURES = ['text', 'stream', 'tools', 'multiturn', 'reasoning', 'replay', 'image'] as const;
export const SCOREBOARD_RUNTIMES = ['sdk', 'node', 'docker', 'worker'] as const;

export type ScoreboardDialect = typeof SCOREBOARD_DIALECTS[number];
export type ScoreboardProviderFamily = typeof SCOREBOARD_PROVIDER_FAMILIES[number];
export type ScoreboardFeature = typeof SCOREBOARD_FEATURES[number];
export type ScoreboardRuntime = typeof SCOREBOARD_RUNTIMES[number];
export type EvidenceState = 'green' | 'yellow' | 'red' | 'stale';

export interface ScoreboardSource {
  /** Exact source commit and tree used to build the captured gateway artifact. */
  readonly revision: string;
  readonly tree: string;
  readonly reviewedSourceDigest: string;
  readonly compiledConfigurationRevision: string;
  readonly compiledConfigurationDigest: string;
}

export interface ScoreboardEvidence {
  readonly evidenceId: string;
  readonly source: ScoreboardSource;
  readonly dialect: ScoreboardDialect;
  readonly providerFamily: ScoreboardProviderFamily;
  readonly modelId: string;
  readonly feature: ScoreboardFeature;
  readonly runtime: ScoreboardRuntime;
  readonly kind: 'offline' | 'client' | 'live';
  /** A real boundary result, never a test count or runner name. `passed` is reserved for a future trusted runner adapter. */
  readonly result: 'passed' | 'unsupported' | 'unrun';
  readonly runnerId: string;
}

export interface GatewayArtifactRunnerCell {
  readonly clientDialectId: string;
  readonly providerId: string;
  /** Canonical catalogue identity, never a public selector or provider wire name. */
  readonly modelId: string;
  readonly upstreamModelId: string;
  readonly deploymentId: string;
  readonly groupId: string;
  readonly projectionContractId: string;
  readonly projectionContractVersion: string;
  readonly evidence?: Readonly<{
    readonly dialect: ScoreboardDialect;
    readonly providerFamily: ScoreboardProviderFamily;
    readonly feature: ScoreboardFeature;
  }>;
  readonly additionalFeatures?: readonly ScoreboardFeature[];
  /** Exact top-level title for an additional rich gateway proof, by runtime. */
  readonly gatewayTestTitles?: Readonly<Partial<Record<ScoreboardRuntime, string>>>;
}

// Current runner expectations, not captured historical evidence. Keep the reviewed
// wire names below; canonical identities come from the sealed production authority,
// independently of the candidate configuration being validated.
const GATEWAY_ARTIFACT_RUNNER_CELLS: Readonly<Record<string, GatewayArtifactRunnerCell>> = Object.freeze(Object.fromEntries(Object.entries({
  'openai-chat-buffered': {
    clientDialectId: 'openai.chat-completions', providerId: 'openai', modelId: 'gpt-5.6-luna', deploymentId: 'openai-chat-completions--gpt-5.6-luna--default',
    groupId: 'openai-gpt-5-6-luna-chat', projectionContractId: 'gateway.openai-chat.v5', projectionContractVersion: '5.0.0',
    evidence: { dialect: 'openai.chat-completions', providerFamily: 'openai', feature: 'text' },
  },
  'openai-chat-streamed': {
    clientDialectId: 'openai.chat-completions', providerId: 'openai', modelId: 'gpt-5.6-luna', deploymentId: 'openai-chat-completions--gpt-5.6-luna--default',
    groupId: 'openai-gpt-5-6-luna-chat', projectionContractId: 'gateway.openai-chat.v5', projectionContractVersion: '5.0.0',
    evidence: { dialect: 'openai.chat-completions', providerFamily: 'openai', feature: 'stream' },
  },
  'openai-responses-buffered': {
    clientDialectId: 'openai.responses', providerId: 'openai', modelId: 'gpt-5.6-luna', deploymentId: 'openai-responses--gpt-5.6-luna--default',
    groupId: 'openai-gpt-5-6-luna-responses', projectionContractId: 'gateway.openai-responses.v2', projectionContractVersion: '2.0.0',
    evidence: { dialect: 'openai.responses', providerFamily: 'openai', feature: 'text' },
  },
  'openai-responses-streamed': {
    clientDialectId: 'openai.responses', providerId: 'openai', modelId: 'gpt-5.6-luna', deploymentId: 'openai-responses--gpt-5.6-luna--default',
    groupId: 'openai-gpt-5-6-luna-responses', projectionContractId: 'gateway.openai-responses.v2', projectionContractVersion: '2.0.0',
    evidence: { dialect: 'openai.responses', providerFamily: 'openai', feature: 'stream' },
  },
  'anthropic-messages-buffered': {
    clientDialectId: 'anthropic.messages', providerId: 'anthropic', modelId: 'claude-sonnet-5', deploymentId: 'anthropic-messages--claude-sonnet-5--default',
    groupId: 'anthropic-claude-sonnet-5-messages', projectionContractId: 'gateway.anthropic-messages.v4', projectionContractVersion: '4.0.0',
    evidence: { dialect: 'anthropic.messages', providerFamily: 'anthropic', feature: 'text' },
  },
  'anthropic-messages-streamed': {
    clientDialectId: 'anthropic.messages', providerId: 'anthropic', modelId: 'claude-sonnet-5', deploymentId: 'anthropic-messages--claude-sonnet-5--default',
    groupId: 'anthropic-claude-sonnet-5-messages', projectionContractId: 'gateway.anthropic-messages.v4', projectionContractVersion: '4.0.0',
    evidence: { dialect: 'anthropic.messages', providerFamily: 'anthropic', feature: 'stream' },
  },
  // The runner must still exercise the reviewed native Google cells, but the
  // scoreboard has only the three public client dialects. These intentionally
  // mint no green record until Google has a reviewed public exposure.
  'google-generate-content-buffered': {
    clientDialectId: 'google.generate-content', providerId: 'google', modelId: 'gemini-3.5-flash-lite', deploymentId: 'google-generate-content--gemini-3.5-flash-lite--default',
    groupId: 'google-gemini-3-5-flash-lite-generate-content', projectionContractId: 'gateway.google-generate-content.v3', projectionContractVersion: '3.0.0',
  },
  'google-generate-content-streamed': {
    clientDialectId: 'google.generate-content', providerId: 'google', modelId: 'gemini-3.5-flash-lite', deploymentId: 'google-generate-content--gemini-3.5-flash-lite--default',
    groupId: 'google-gemini-3-5-flash-lite-generate-content', projectionContractId: 'gateway.google-generate-content.v3', projectionContractVersion: '3.0.0',
  },
  'anthropic-messages-to-openai-chat-buffered': {
    clientDialectId: 'anthropic.messages', providerId: 'openai', modelId: 'chat-latest', deploymentId: 'openai-chat-completions--chat-latest--default',
    groupId: 'anthropic-chat-latest-messages', projectionContractId: 'gateway.anthropic-messages.v4', projectionContractVersion: '4.0.0',
    evidence: { dialect: 'anthropic.messages', providerFamily: 'openai', feature: 'text' },
  },
  'anthropic-messages-to-openai-chat-streamed': {
    clientDialectId: 'anthropic.messages', providerId: 'openai', modelId: 'chat-latest', deploymentId: 'openai-chat-completions--chat-latest--default',
    groupId: 'anthropic-chat-latest-messages', projectionContractId: 'gateway.anthropic-messages.v4', projectionContractVersion: '4.0.0',
    evidence: { dialect: 'anthropic.messages', providerFamily: 'openai', feature: 'stream' },
  },
  'openai-chat-to-anthropic-messages-buffered': {
    clientDialectId: 'openai.chat-completions', providerId: 'anthropic', modelId: 'claude-sonnet-5', deploymentId: 'anthropic-messages--claude-sonnet-5--default',
    groupId: 'openai-chat-claude-sonnet-5', projectionContractId: 'gateway.openai-chat.v5', projectionContractVersion: '5.0.0',
    evidence: { dialect: 'openai.chat-completions', providerFamily: 'anthropic', feature: 'text' },
  },
  'openai-chat-to-anthropic-messages-streamed': {
    clientDialectId: 'openai.chat-completions', providerId: 'anthropic', modelId: 'claude-sonnet-5', deploymentId: 'anthropic-messages--claude-sonnet-5--default',
    groupId: 'openai-chat-claude-sonnet-5', projectionContractId: 'gateway.openai-chat.v5', projectionContractVersion: '5.0.0',
    evidence: { dialect: 'openai.chat-completions', providerFamily: 'anthropic', feature: 'stream' },
  },
  'openai-chat-to-anthropic-messages-tool-roundtrip': {
    clientDialectId: 'openai.chat-completions', providerId: 'anthropic', modelId: 'claude-sonnet-5', deploymentId: 'anthropic-messages--claude-sonnet-5--default',
    groupId: 'openai-chat-claude-sonnet-5', projectionContractId: 'gateway.openai-chat.v5', projectionContractVersion: '5.0.0',
    evidence: { dialect: 'openai.chat-completions', providerFamily: 'anthropic', feature: 'tools' },
    additionalFeatures: ['multiturn'],
  },
  'openai-responses-to-anthropic-messages-tool-roundtrip': {
    clientDialectId: 'openai.responses', providerId: 'anthropic', modelId: 'claude-sonnet-5', deploymentId: 'anthropic-messages--claude-sonnet-5--default',
    groupId: 'openai-responses-claude-sonnet-5', projectionContractId: 'gateway.openai-responses.v2', projectionContractVersion: '2.0.0',
    evidence: { dialect: 'openai.responses', providerFamily: 'anthropic', feature: 'tools' },
    additionalFeatures: ['multiturn', 'replay'],
    gatewayTestTitles: {
      node: 'built Node CLI persists canonical Responses-to-Sonnet history across three turns',
      docker: 'built Docker gateway persists canonical Responses-to-Sonnet history across three turns',
      worker: 'packed Worker persists canonical Responses-to-Sonnet history across three turns',
    },
  },
  'openai-responses-to-google-tool-roundtrip': {
    clientDialectId: 'openai.responses', providerId: 'google', modelId: 'gemini-3.5-flash-lite', deploymentId: 'google-generate-content--gemini-3.5-flash-lite--default',
    groupId: 'openai-responses-gemini-3-5-flash-lite', projectionContractId: 'gateway.openai-responses.v2', projectionContractVersion: '2.0.0',
    evidence: { dialect: 'openai.responses', providerFamily: 'google', feature: 'tools' },
    additionalFeatures: ['multiturn', 'replay'],
    gatewayTestTitles: {
      node: 'built Node CLI persists streamed Responses-to-Google signed tool history across three turns',
      docker: 'built Docker gateway persists canonical Responses-to-Google history across three turns',
      worker: 'packed Worker persists canonical Responses-to-Google history across three turns',
    },
  },
  'openai-chat-to-google-tool-roundtrip': {
    clientDialectId: 'openai.chat-completions', providerId: 'google', modelId: 'gemini-3.5-flash-lite', deploymentId: 'google-generate-content--gemini-3.5-flash-lite--default',
    groupId: 'openai-chat-gemini-3-5-flash-lite', projectionContractId: 'gateway.openai-chat.custom.v5', projectionContractVersion: '5.0.0',
    evidence: { dialect: 'openai.chat-completions', providerFamily: 'google', feature: 'tools' },
    additionalFeatures: ['multiturn'],
    gatewayTestTitles: {
      node: 'built Node CLI preserves a derived signed Google tool-result roundtrip from openai.chat-completions',
      docker: 'built Docker gateway preserves a derived signed Google tool-result roundtrip from openai.chat-completions',
      worker: 'packed Worker preserves a derived signed Google tool-result roundtrip from openai.chat-completions',
    },
  },
  'anthropic-messages-to-google-tool-roundtrip': {
    clientDialectId: 'anthropic.messages', providerId: 'google', modelId: 'gemini-3.5-flash-lite', deploymentId: 'google-generate-content--gemini-3.5-flash-lite--default',
    groupId: 'anthropic-gemini-3-5-flash-lite-messages', projectionContractId: 'gateway.anthropic-messages.v4', projectionContractVersion: '4.0.0',
    evidence: { dialect: 'anthropic.messages', providerFamily: 'google', feature: 'tools' },
    additionalFeatures: ['multiturn'],
    gatewayTestTitles: {
      node: 'built Node CLI preserves a derived signed Google tool-result roundtrip from anthropic.messages',
      docker: 'built Docker gateway preserves a derived signed Google tool-result roundtrip from anthropic.messages',
      worker: 'packed Worker preserves a derived signed Google tool-result roundtrip from anthropic.messages',
    },
  },
} as const).map(([id, cell]) => {
  const modelId = COMPILED_PROVIDER_CONFIGURATION.deployments.find((deployment) => deployment.deploymentId === cell.deploymentId)?.modelId;
  if (modelId === undefined) throw new Error(`gateway runner ${id} has no reviewed canonical model identity`);
  return [id, deepFreeze({ ...cell, modelId, upstreamModelId: cell.modelId })];
})));
export const UNSCORED_NATIVE_GOOGLE_BASELINE_IDS = Object.freeze([
  'google-generate-content-buffered',
  'google-generate-content-streamed',
] as const);
export const RICH_GATEWAY_CELL_IDS = deepFreeze({
  node: ['openai-responses-to-google-tool-roundtrip', 'openai-responses-to-anthropic-messages-tool-roundtrip', 'openai-chat-to-google-tool-roundtrip', 'anthropic-messages-to-google-tool-roundtrip'],
  docker: ['openai-responses-to-google-tool-roundtrip', 'openai-responses-to-anthropic-messages-tool-roundtrip', 'openai-chat-to-google-tool-roundtrip', 'anthropic-messages-to-google-tool-roundtrip'],
  worker: ['openai-responses-to-google-tool-roundtrip', 'openai-responses-to-anthropic-messages-tool-roundtrip', 'openai-chat-to-google-tool-roundtrip', 'anthropic-messages-to-google-tool-roundtrip'],
} as const);
export const TOOL_ROUNDTRIP_CELL_ID = 'openai-chat-to-anthropic-messages-tool-roundtrip';
const CAPTURED_EVIDENCE = new WeakSet<object>();

/** Verify-only identity check. It cannot register or mint evidence. */
export function isPublicCapturedEvidence(evidence: unknown): boolean {
  return typeof evidence === 'object' && evidence !== null && CAPTURED_EVIDENCE.has(evidence);
}

export function derivedTextStreamRunnerCells(compiled: CompiledProviderConfiguration, entries: readonly PostSdkOfflinePublicTextStreamCellV2[] = createPostSdkArtifactTextStreamRepresentativesV2(compiled)): readonly Readonly<{ id: string; cell: GatewayArtifactRunnerCell }>[] {
  const groups = new Map(compiled.deploymentGroups.map((group) => [group.groupId, group]));
  const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const ids = new Set<string>();
  return Object.freeze(entries.map((entry) => {
    if (ids.has(entry.id)) throw new Error(`gateway inventory repeats test id ${entry.id}`);
    ids.add(entry.id);
    const group = groups.get(entry.groupId);
    const deployment = deployments.get(entry.deploymentId);
    const dialect = SCOREBOARD_DIALECTS.find((candidate) => candidate === entry.clientDialectId);
    const family = deployment === undefined ? undefined : providerFamily(deployment.providerId);
    if (group === undefined || deployment === undefined || dialect === undefined
      || entry.canonicalModelId !== deployment.modelId
      || entry.upstreamModelId !== deployment.upstreamModelId
      || group.operation.clientDialectId !== entry.clientDialectId
      || !group.deploymentIds.includes(entry.deploymentId)) {
      throw new Error(`gateway inventory ${entry.id} does not match compiled authority`);
    }
    const feature: ScoreboardFeature = entry.stream ? 'stream' : 'text';
    const cell: GatewayArtifactRunnerCell = deepFreeze({
      clientDialectId: entry.clientDialectId,
      providerId: deployment.providerId,
      modelId: entry.canonicalModelId,
      upstreamModelId: entry.upstreamModelId,
      deploymentId: entry.deploymentId,
      groupId: entry.groupId,
      projectionContractId: group.projectionContract.projectionContractId,
      projectionContractVersion: group.projectionContract.projectionContractVersion,
      ...(family === undefined ? {} : { evidence: { dialect, providerFamily: family, feature } }),
    });
    assertTrustedProjection(compiled, cell);
    return Object.freeze({ id: entry.id, cell });
  }));
}

export function derivedRichRunnerCells(compiled: CompiledProviderConfiguration): readonly Readonly<{ id: string; cell: GatewayArtifactRunnerCell }>[] {
  // A Group's identity is per member: a representative is its one reachable member, among others the Group may span.
  const member = (groupId: string, deploymentId: string) => `${groupId}\0${deploymentId}`;
  const identities = new Map(derivedTextStreamRunnerCells(compiled, createPostSdkOfflinePublicTextStreamInventoryV2(compiled)).map(({ cell }) => [member(cell.groupId, cell.deploymentId), cell]));
  const ids = new Set<string>();
  return Object.freeze(createPostSdkArtifactRichRepresentativesV2(compiled).map((entry) => {
    const identity = identities.get(member(entry.groupId, entry.deploymentId));
    if (ids.has(entry.id) || identity === undefined
      || identity.deploymentId !== entry.deploymentId
      || identity.modelId !== entry.canonicalModelId
      || identity.clientDialectId !== entry.clientDialectId
      || identity.projectionContractId !== entry.projectionContractId
      || identity.projectionContractVersion !== entry.projectionContractVersion) {
      throw new Error(`rich gateway inventory ${entry.id} does not match compiled authority`);
    }
    ids.add(entry.id);
    const cell: GatewayArtifactRunnerCell = Object.freeze({
      ...identity,
      ...(identity.evidence === undefined ? {} : { evidence: Object.freeze({ ...identity.evidence, feature: 'tools' as const }) }),
      additionalFeatures: Object.freeze(['multiturn', 'replay'] as const),
    });
    assertTrustedProjection(compiled, cell);
    return Object.freeze({ id: entry.id, cell });
  }));
}

/** Parsing diagnoses completeness only; it cannot mint trusted evidence. */
export function parseDerivedRichGatewayTitles(results: readonly GatewayRunnerResult[], runtime: 'node' | 'docker' | 'worker', ids: readonly string[]): ReadonlySet<string> {
  const prefix = runtime === 'node' ? 'built Node CLI verifies ' : runtime === 'docker' ? 'built Docker gateway verifies ' : 'packed Worker verifies ';
  return parseTopLevelRunnerResults(results, prefix, ' across three public turns', ids, true);
}

// The gateway-artifact runners are Vitest files, split into parts so CI can
// spread them across machines (gateway-image.yml). A capture runs every part
// of its variant, as it once ran the variant's single node:test file.
const POST_SDK = 'typescript/packages/_live-conformance/src/post-sdk';
export const NODE_GATEWAY_ARTIFACT_FILES = Object.freeze(['sealed', 'rich-1', 'rich-2', 'rich-3', 'rich-4', 'rich-5', 'rich-6', 'launcher-1', 'launcher-2', 'relay', 'startup', 'transcripts']
  .map((part) => `${POST_SDK}/built-node-cli.${part}.gateway-artifact.ts`));
export const DOCKER_GATEWAY_ARTIFACT_FILES = Object.freeze(['readiness', 'relay', 'startup', 'store-migration', 'transcripts', 'custom-grammar', 'text-1', 'text-2', 'text-3', 'text-4', 'text-5', 'text-6', 'text-7', 'text-8', 'rich-1', 'rich-2', 'rich-3', 'rich-4', 'rich-5']
  .map((part) => `${POST_SDK}/built-docker-image.${part}.gateway-artifact.ts`));

/**
 * Captures the existing built Node CLI gateway-artifact runner through its
 * Vitest project's JSON report. The runner mapping is closed here: callers can
 * neither manufacture a passing record nor name a different test as proof for a
 * matrix cell.
 *
 * This is intentionally Node-only. Docker and Worker use their own boundary
 * runners and cannot receive evidence from this adapter.
 */
export async function captureNodeGatewayEvidence(input: {
  readonly repositoryRoot: string;
  readonly source: ScoreboardSource;
  readonly runtime: ScoreboardRuntime;
}): Promise<readonly ScoreboardEvidence[]> {
  if (input.runtime !== 'node') throw new Error(`Node gateway capture cannot produce ${input.runtime} evidence`);
  return captureTopLevelGatewayEvidence({
    ...input, ...NODE_GATEWAY_RUNNER, label: 'Node gateway capture',
    project: 'self-host:post-sdk', testFiles: NODE_GATEWAY_ARTIFACT_FILES,
    preparation: [{ command: 'pnpm', args: ['exec', 'tsc', '-b'], directory: 'typescript', label: 'workspace build', timeoutMs: 120_000 }],
    timeoutMs: 900_000,
  });
}

/**
 * Captures the existing production Docker gateway-artifact suite. The suite is
 * closed to the selected exact text/stream and three-turn representatives.
 */
export async function captureDockerGatewayEvidence(input: {
  readonly repositoryRoot: string;
  readonly source: ScoreboardSource;
  readonly runtime: ScoreboardRuntime;
}): Promise<readonly ScoreboardEvidence[]> {
  if (input.runtime !== 'docker') throw new Error(`Docker gateway capture cannot produce ${input.runtime} evidence`);
  return captureTopLevelGatewayEvidence({
    ...input,
    ...DOCKER_GATEWAY_RUNNER,
    label: 'Docker gateway capture',
    project: 'self-host:post-sdk',
    testFiles: DOCKER_GATEWAY_ARTIFACT_FILES,
    preparation: [{ command: 'pnpm', args: ['exec', 'tsc', '-b'], directory: 'typescript', label: 'workspace build', timeoutMs: 120_000 }],
    timeoutMs: 1_800_000,
  });
}

/** How one variant's runner results map to its closed matrix cells. */
export type GatewayRunnerMapping = Readonly<{
  readonly runtime: 'node' | 'docker' | 'worker';
  /** The built-Node runner reports its text/stream cells inside one suite. */
  readonly cellFormat?: 'nested-node';
  readonly runnerId: string;
  readonly testTitlePrefix: string;
  readonly testTitleSuffix: string;
  readonly toolRoundtripTitle: string;
}>;

/** How the built Node CLI runner's results map to evidence. */
export const NODE_GATEWAY_RUNNER: GatewayRunnerMapping = Object.freeze({
  runtime: 'node', cellFormat: 'nested-node', runnerId: 'post-sdk-gateway-artifacts.v1',
  testTitlePrefix: '', testTitleSuffix: '',
  toolRoundtripTitle: 'built Node CLI preserves a derived Chat tool-result roundtrip to Anthropic',
});

/** How the built Docker image runner's results map to evidence. */
export const DOCKER_GATEWAY_RUNNER: GatewayRunnerMapping = Object.freeze({
  runtime: 'docker', runnerId: 'post-sdk-gateway-artifacts.v1',
  testTitlePrefix: 'built Docker gateway executes ',
  testTitleSuffix: ' through its one sealed final SDK fetch',
  toolRoundtripTitle: 'built Docker gateway preserves a derived Chat tool-result roundtrip to Anthropic',
});

/** Shared capture lifecycle. Executable descriptors cannot supply or bless evidence:
 * exact source/config checks and bounded runner-result membership remain owned here. */
type ExtraGatewayCaptureConfiguration = GatewayRunnerMapping & Readonly<{
  readonly label: string;
  /** The Vitest project and the tracked repository-relative files the capture runs. */
  readonly project: string;
  readonly testFiles: readonly string[];
  /** The tracked repository-relative Vitest config that defines `project`, when it is not a project of `typescript/`'s root config. */
  readonly vitestConfig?: string;
  readonly preparation: readonly {
    readonly command: string;
    readonly args: readonly string[];
    readonly directory: string;
    readonly label: string;
    readonly timeoutMs: number;
  }[];
  readonly timeoutMs: number;
}>;

/** Each extra capture owns its object identities; ordinary public captures and
 * callers cannot register supplied green evidence in this private set. */
export function createExtraGatewayCapture(configuration: ExtraGatewayCaptureConfiguration) {
  const fixed = { ...configuration, testFiles: [...configuration.testFiles], preparation: configuration.preparation.map((step) => ({ ...step, args: [...step.args] })) };
  const captured = new WeakSet<object>();
  return {
    capture: (input: { readonly repositoryRoot: string; readonly source: ScoreboardSource }) =>
      captureTopLevelGatewayEvidence({ ...fixed, repositoryRoot: input.repositoryRoot, source: input.source }, captured),
    createCompatibilityScoreboard: (input: Parameters<typeof createCompatibilityScoreboard>[0]): CompatibilityScoreboard => {
      assertSourceMatchesCompiled(input.source, input.compiled);
      for (const entry of input.evidence ?? []) assertEvidenceShape(input.source, entry, captured);
      return projectCompatibilityScoreboard(input);
    },
  };
}

async function captureTopLevelGatewayEvidence(input: ExtraGatewayCaptureConfiguration & Readonly<{
  readonly repositoryRoot: string;
  readonly source: ScoreboardSource;
}>, captured: WeakSet<object> = CAPTURED_EVIDENCE): Promise<readonly ScoreboardEvidence[]> {
  input = deepFreeze({ ...input, source: { ...input.source }, testFiles: [...input.testFiles], preparation: input.preparation.map((step) => ({ ...step, args: [...step.args] })) });
  assertCaptureCheckout(input.repositoryRoot, input.source, input.label);
  validateCaptureExecutables(input);
  const compiled = validateCompiledAuthority(COMPILED_PROVIDER_CONFIGURATION);
  assertSourceMatchesCompiled(input.source, compiled);
  // Refuse a projection the compiled authority no longer admits before anything runs.
  gatewayCaptureCells(compiled, input);
  for (const file of input.testFiles) {
    if (!existsSync(join(input.repositoryRoot, file))) throw new Error(`${input.label} runner is missing from the supplied repository root`);
  }
  const before = checkedGitSource(input.repositoryRoot);
  for (const step of input.preparation) {
    assertUnchangedCaptureCheckout(input.repositoryRoot, input.source, before, input.label);
    validateCaptureExecutables(input);
    await runBoundedScoreboardProcess(step.command, step.args, join(input.repositoryRoot, step.directory), step.label, step.timeoutMs);
    assertUnchangedCaptureCheckout(input.repositoryRoot, input.source, before, input.label);
  }
  validateCaptureExecutables(input);
  const results = await runVitestRunner(input.repositoryRoot, input.project, input.testFiles, input.label, input.timeoutMs, input.vitestConfig);
  assertUnchangedCaptureCheckout(input.repositoryRoot, input.source, before, input.label);
  const evidence = mapGatewayRunnerEvidence(input.source, compiled, input, results);
  for (const entry of evidence) captured.add(entry);
  return evidence;
}

/** The closed cells a variant's runner must prove, in evidence order, with the test id of each. */
function gatewayCaptureCells(compiled: CompiledProviderConfiguration, mapping: GatewayRunnerMapping) {
  const textStream = derivedTextStreamRunnerCells(compiled);
  const rich = derivedRichRunnerCells(compiled);
  const baseline = selectGatewayArtifactRunnerCells(UNSCORED_NATIVE_GOOGLE_BASELINE_IDS);
  const legacyIds = [TOOL_ROUNDTRIP_CELL_ID, ...RICH_GATEWAY_CELL_IDS[mapping.runtime]];
  const legacy = selectGatewayArtifactRunnerCells(legacyIds);
  const genericIds = [...textStream.map(({ id }) => id), ...UNSCORED_NATIVE_GOOGLE_BASELINE_IDS];
  const middleIds = mapping.cellFormat === 'nested-node' ? [...rich.map(({ id }) => id), ...UNSCORED_NATIVE_GOOGLE_BASELINE_IDS] : [...UNSCORED_NATIVE_GOOGLE_BASELINE_IDS, ...rich.map(({ id }) => id)];
  const middleCells = mapping.cellFormat === 'nested-node' ? [...rich.map(({ cell }) => cell), ...baseline] : [...baseline, ...rich.map(({ cell }) => cell)];
  const capturedIds = [...textStream.map(({ id }) => id), ...middleIds, ...legacyIds];
  const cells = [...textStream.map(({ cell }) => cell), ...middleCells, ...legacy];
  for (const cell of cells) assertTrustedProjection(compiled, cell);
  return { cells, capturedIds, genericIds, richIds: rich.map(({ id }) => id) };
}

/**
 * Maps one runner's reported results to evidence records, refusing any missing,
 * failed, skipped, duplicated or unexpected mapped test. Pure projection only:
 * the records have NO trusted capture provenance; a capture registers its own.
 */
export function mapGatewayRunnerEvidence(
  source: ScoreboardSource,
  compiled: CompiledProviderConfiguration,
  mapping: GatewayRunnerMapping,
  results: readonly GatewayRunnerResult[],
): readonly ScoreboardEvidence[] {
  const { cells, capturedIds, genericIds, richIds } = gatewayCaptureCells(compiled, mapping);
  const passed = new Set(mapping.cellFormat === 'nested-node'
    ? parseNodeRunnerResults(results, genericIds)
    : parseTopLevelRunnerResults(results, mapping.testTitlePrefix, mapping.testTitleSuffix, genericIds, true));
  for (const id of parseDerivedRichGatewayTitles(results, mapping.runtime, richIds)) passed.add(id);
  parseTopLevelRunnerResults(results, '', '', [mapping.toolRoundtripTitle]);
  passed.add(TOOL_ROUNDTRIP_CELL_ID);
  parseRichGatewayTitles(results, mapping.runtime, RICH_GATEWAY_CELL_IDS[mapping.runtime], passed);
  return projectGatewayEvidence(source, mapping.runtime, mapping.runnerId, cells, capturedIds, passed);
}

function validateCaptureExecutables(input: ExtraGatewayCaptureConfiguration & { readonly repositoryRoot: string }): void {
  const root = realpathSync(input.repositoryRoot);
  const contained = (path: string): string => {
    if (path === '' || path.includes('\\') || isAbsolute(path) || posix.normalize(path) !== path || path.split('/').includes('..'))
      throw new Error('capture paths must be normalized repository-relative paths');
    const target = realpathSync(join(root, path));
    const actual = relative(root, target);
    if (actual === '..' || actual.startsWith('../') || isAbsolute(actual)) throw new Error('capture path escapes repository');
    return actual;
  };
  const tracked = (path: string): void => {
    const actual = contained(path);
    if (!statSync(join(root, actual)).isFile()) throw new Error('capture executable must be a tracked file');
    for (const candidate of new Set([path, actual])) {
      try {
        const members = execFileSync('/usr/bin/git', ['ls-files', '-z', '--error-unmatch', '--', `:(literal)${candidate}`], { cwd: root, env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        if (members !== `${candidate}\0`) throw new Error('not an exact tracked member');
      } catch { throw new Error('capture executable must be tracked in repository source'); }
    }
  };
  if (input.testFiles.length === 0) throw new Error('capture requires its runner files');
  for (const file of input.testFiles) tracked(file);
  if (input.vitestConfig !== undefined) tracked(input.vitestConfig);
  for (const step of input.preparation) {
    const directory = contained(step.directory);
    if (!statSync(join(root, directory)).isDirectory()) throw new Error('capture preparation requires a repository directory');
    if (step.command === 'pnpm' && (JSON.stringify(step.args) === JSON.stringify(['exec', 'tsc', '-b']) || JSON.stringify(step.args) === JSON.stringify(['install', '--frozen-lockfile']))) continue;
    if (step.command !== process.execPath || step.args.length !== 2) throw new Error('capture preparation executable form is not supported');
    const script = step.args[0] === '--test' ? step.args[1]! : step.args[1] === '--reuse-built' ? step.args[0]! : '';
    if (script.startsWith('-') || script === '') throw new Error('capture preparation requires a tracked script');
    if (isAbsolute(script) || posix.normalize(script) !== script || script.includes('\\') || script.split('/').includes('..')) throw new Error('capture script must be normalized and relative');
    tracked(posix.join(step.directory, script));
  }
}

export function parseRichGatewayTitles(
  results: readonly GatewayRunnerResult[],
  runtime: 'node' | 'docker' | 'worker',
  ids: readonly string[],
  passed: Set<string>,
): void {
  for (const id of ids) {
    const cell = GATEWAY_ARTIFACT_RUNNER_CELLS[id];
    const title = cell?.gatewayTestTitles?.[runtime];
    if (title === undefined) throw new Error(`${runtime} gateway artifact runner lacks an exact title for ${id}`);
    parseTopLevelRunnerResults(results, '', '', [title]);
    passed.add(id);
  }
}

export function selectGatewayArtifactRunnerCells(ids: readonly string[]): readonly GatewayArtifactRunnerCell[] {
  return ids.map((id) => {
    const cell = GATEWAY_ARTIFACT_RUNNER_CELLS[id];
    if (cell === undefined) throw new Error(`trusted gateway artifact cell ${id} is missing`);
    return cell;
  });
}

/** Pure projection only: these objects have NO trusted capture provenance. */
export function projectGatewayEvidence(
  source: ScoreboardSource,
  runtime: 'node' | 'docker' | 'worker',
  runnerId: string,
  cells: readonly GatewayArtifactRunnerCell[],
  ids: readonly string[],
  passed: ReadonlySet<string>,
): readonly ScoreboardEvidence[] {
  const output: ScoreboardEvidence[] = [];
  for (const [index, cell] of cells.entries()) {
    const testId = ids[index]!;
    if (!passed.has(testId)) throw new Error(`${runtime} gateway artifact runner did not report a passing ${testId} test`);
    if (cell.evidence === undefined) continue;
    const features = gatewayArtifactEvidenceFeaturesForCell(cell);
    for (const feature of features) {
      const evidence = Object.freeze({
      evidenceId: features.length === 1 ? `${runnerId}:${runtime}:${testId}` : `${runnerId}:${runtime}:${testId}:${feature}`,
      source: Object.freeze({ ...source }),
      dialect: cell.evidence.dialect,
      providerFamily: cell.evidence.providerFamily,
      modelId: cell.modelId,
      feature,
      runtime,
      kind: 'offline' as const,
      result: 'passed' as const,
      runnerId,
      });
      output.push(evidence);
    }
  }
  return output;
}

/** The immutable feature projection minted for one reviewed gateway-artifact case. */
export function gatewayArtifactEvidenceFeaturesV2(id: string): readonly ScoreboardFeature[] {
  const cell = GATEWAY_ARTIFACT_RUNNER_CELLS[id];
  if (cell?.evidence === undefined) throw new Error(`trusted gateway artifact cell ${id} has no evidence mapping`);
  return gatewayArtifactEvidenceFeaturesForCell(cell);
}

function gatewayArtifactEvidenceFeaturesForCell(cell: GatewayArtifactRunnerCell): readonly ScoreboardFeature[] {
  if (cell.evidence === undefined) throw new Error('trusted gateway artifact cell has no evidence mapping');
  return Object.freeze([cell.evidence.feature, ...(cell.additionalFeatures ?? [])]);
}

/** The tree this adapter is part of: its `typescript/` holds the workspace every runner uses. */
function ownTreeRoot(): string {
  return realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../..'));
}

/**
 * The checkouts a capture may run from: this adapter's own tree, and the Git
 * checkout that holds it when the tree is a subdirectory of a larger
 * repository, as it is where Tokedex is maintained.
 */
function ownRepositoryRoots(): readonly string[] {
  const tree = ownTreeRoot();
  let top = tree;
  while (!existsSync(join(top, '.git')) && dirname(top) !== top) top = dirname(top);
  return existsSync(join(top, '.git')) ? [...new Set([tree, top])] : [tree];
}

function assertCaptureCheckout(repositoryRoot: string, source: ScoreboardSource, label: string): void {
  if (!ownRepositoryRoots().includes(realpathSync(repositoryRoot))) {
    throw new Error(`${label} repository root must be the checkout containing this capture adapter`);
  }
  assertSourceShape(source);
  const before = checkedGitSource(repositoryRoot);
  if (before.revision !== source.revision || before.tree !== source.tree) {
    throw new Error(`${label} source revision is stale before execution`);
  }
  if (!before.clean) throw new Error(`${label} requires a clean tracked and untracked source tree`);
}

function assertUnchangedCaptureCheckout(
  repositoryRoot: string,
  source: ScoreboardSource,
  before: Readonly<{ revision: string; tree: string; clean: boolean }>,
  label: string,
): void {
  const after = checkedGitSource(repositoryRoot);
  if (!after.clean || after.revision !== before.revision || after.tree !== before.tree
    || after.revision !== source.revision || after.tree !== source.tree) {
    throw new Error(`${label} source revision changed during execution`);
  }
}

function assertSourceShape(source: ScoreboardSource): void {
  if (!/^[0-9a-f]{40}$/u.test(source.revision)) throw new Error('scoreboard source revision must be an exact lowercase Git SHA-1');
  for (const [name, value] of Object.entries(source)) {
    if (typeof value !== 'string' || value.length === 0) throw new Error(`scoreboard source ${name} is missing or malformed`);
  }
}

function checkedGitSource(repositoryRoot: string): Readonly<{ revision: string; tree: string; clean: boolean }> {
  const git = (args: readonly string[]): string => execFileSync('/usr/bin/git', args, {
    cwd: repositoryRoot,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  return Object.freeze({
    revision: git(['rev-parse', 'HEAD']),
    tree: git(['rev-parse', 'HEAD^{tree}']),
    clean: git(['status', '--porcelain=v1', '--untracked-files=all']) === '',
  });
}

/** Internal capture contract check; expectations must come from independent authority. */
export function assertTrustedProjection(
  compiled: CompiledProviderConfiguration,
  expected: GatewayArtifactRunnerCell,
): void {
  const group = compiled.deploymentGroups.find((candidate) => candidate.groupId === expected.groupId);
  if (group === undefined
    || group.operation.clientDialectId !== expected.clientDialectId
    || group.projectionContract.projectionContractId !== expected.projectionContractId
    || group.projectionContract.projectionContractVersion !== expected.projectionContractVersion
    || !group.deploymentIds.some((deploymentId) => {
      const deployment = compiled.deployments.find((candidate) => candidate.deploymentId === deploymentId);
      return deploymentId === expected.deploymentId
        && deployment?.providerId === expected.providerId
        && deployment.modelId === expected.modelId
        && deployment.upstreamModelId === expected.upstreamModelId;
    })) {
    throw new Error(`Node gateway capture trusted projection ${expected.groupId} does not match compiled authority`);
  }
}

/** Credential-free guard that every closed gateway-capture projection remains admitted. */
export function assertTrustedGatewayCaptureProjectionsV2(
  compiled: CompiledProviderConfiguration = COMPILED_PROVIDER_CONFIGURATION,
): void {
  for (const cell of Object.values(GATEWAY_ARTIFACT_RUNNER_CELLS)) assertTrustedProjection(compiled, cell);
}

/** Runs the variant's files in their Vitest project and reads its JSON report. */
async function runVitestRunner(repositoryRoot: string, project: string, testFiles: readonly string[], label: string, timeoutMs: number, vitestConfig?: string): Promise<readonly GatewayRunnerResult[]> {
  const workspace = join(ownTreeRoot(), 'typescript');
  const directory = mkdtempSync(join(tmpdir(), 'tokedex-scoreboard-'));
  try {
    const report = join(directory, 'report.json');
    const root = realpathSync(repositoryRoot);
    const filters = testFiles.map((file) => relative(workspace, join(root, file)));
    const config = vitestConfig === undefined ? [] : ['--config', join(root, vitestConfig)];
    await runBoundedScoreboardProcess(process.execPath, [join(workspace, 'node_modules/vitest/vitest.mjs'), 'run', ...config, '--project', project, '--reporter=json', `--outputFile=${report}`, ...filters], workspace, label, timeoutMs);
    return gatewayRunnerResultsFromVitestJson(readFileSync(report, 'utf8'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Ordinary bounded output only; confers no capture or evidence authority. */
export function runBoundedScoreboardProcess(command: string, args: readonly string[], cwd: string, label: string, timeoutMs: number): Promise<Readonly<{ stdout: string; stderr: string }>> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let stopReason: 'timeout' | 'output limit' | undefined;
    let forceKill: ReturnType<typeof setTimeout> | undefined;
    const stop = (reason: 'timeout' | 'output limit'): void => {
      if (stopReason !== undefined) return;
      stopReason = reason;
      child.kill('SIGTERM');
      forceKill = setTimeout(() => child.kill('SIGKILL'), 1_000);
    };
    const append = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
      if (stream === 'stdout') stdout += chunk.toString('utf8');
      else stderr += chunk.toString('utf8');
      if (stdout.length + stderr.length > 2_000_000) stop('output limit');
    };
    child.stdout.on('data', (chunk: Buffer) => append('stdout', chunk));
    child.stderr.on('data', (chunk: Buffer) => append('stderr', chunk));
    const timeout = setTimeout(() => stop('timeout'), timeoutMs);
    child.once('error', reject);
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      if (forceKill !== undefined) clearTimeout(forceKill);
      if (stopReason !== undefined) reject(new Error(`${label} exceeded its ${stopReason}; output: ${(stdout + stderr).slice(-8_000)}`));
      else if (code !== 0) reject(new Error(`${label} failed (${signal ?? code}); output: ${(stdout + stderr).slice(-8_000)}`));
      else resolve(Object.freeze({ stdout, stderr }));
    });
  });
}

/** Pure first-occurrence argv lookup; does not validate or dispatch captures. */
export function scoreboardOption(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

/** One test a gateway-artifact runner reported: its suite titles and its own, and its status. */
export type GatewayRunnerResult = Readonly<{ readonly path: readonly string[]; readonly status: string }>;

/** Every test a Vitest JSON report (`--reporter=json`) names, with its full suite path. */
export function gatewayRunnerResultsFromVitestJson(report: string): readonly GatewayRunnerResult[] {
  const files = (JSON.parse(report) as { testResults?: unknown }).testResults;
  if (!Array.isArray(files)) throw new Error('gateway artifact runner report has no test results');
  const results: GatewayRunnerResult[] = [];
  for (const file of files as { assertionResults?: unknown }[]) {
    if (!Array.isArray(file?.assertionResults)) throw new Error('gateway artifact runner report has a malformed test file');
    for (const assertion of file.assertionResults as { ancestorTitles?: unknown; title?: unknown; status?: unknown }[]) {
      const { ancestorTitles, title, status } = assertion ?? {};
      if (!Array.isArray(ancestorTitles) || !ancestorTitles.every((entry) => typeof entry === 'string')
        || typeof title !== 'string' || typeof status !== 'string') {
        throw new Error('gateway artifact runner report has a malformed test');
      }
      results.push(Object.freeze({ path: Object.freeze([...(ancestorTitles as string[]), title]), status }));
    }
  }
  return Object.freeze(results);
}

const SEALED_NODE_SUITE = 'built Node CLI executes representative buffered and streamed cells through the sealed relay';

/**
 * Accepts only the named cases of the closed built-Node suite, each reported
 * once and passed. It does not create evidence; captureNodeGatewayEvidence
 * remains the sole mint.
 */
export function parseNodeRunnerResults(results: readonly GatewayRunnerResult[], expectedIds: readonly string[]): ReadonlySet<string> {
  const expected = new Set(expectedIds);
  if (expected.size !== expectedIds.length) throw new Error('Node gateway artifact runner expected test ids must be unique');
  const passed = new Set<string>();
  const failed = new Set<string>();
  let reported = false;
  for (const { path, status } of results) {
    if (path[0] !== SEALED_NODE_SUITE) continue;
    reported = true;
    const id = path.slice(1).join(' > ');
    if (path.length !== 2 || !expected.has(id)) {
      failed.add(`unexpected ${id}`);
      continue;
    }
    if (status === 'passed' && !passed.has(id)) passed.add(id);
    else failed.add(id);
  }
  if (failed.size > 0) throw new Error(`Node gateway artifact runner reported failed mapped tests: ${[...failed].join(', ')}`);
  if (!reported) throw new Error('Node gateway artifact runner did not complete the mapped built-Node suite');
  const missing = expectedIds.filter((testId) => !passed.has(testId));
  if (missing.length > 0) throw new Error(`Node gateway artifact runner did not report required mapped tests: ${missing.join(', ')}`);
  parseTopLevelRunnerResults(results, '', '', ['built Node CLI preserves a derived Chat tool-result roundtrip to Anthropic']);
  passed.add(TOOL_ROUNDTRIP_CELL_ID);
  return new Set(passed);
}

/**
 * Accepts only top-level cases titled `${titlePrefix}${id}${titleSuffix}`,
 * each reported once and passed; a skipped, todo, failed or repeated case
 * fails, and with `rejectUnexpected` so does an id outside `expectedIds`.
 */
export function parseTopLevelRunnerResults(
  results: readonly GatewayRunnerResult[],
  titlePrefix: string,
  titleSuffix: string,
  expectedIds: readonly string[],
  rejectUnexpected = false,
): ReadonlySet<string> {
  const expected = new Set(expectedIds);
  if (expected.size !== expectedIds.length) throw new Error('gateway artifact runner expected test ids must be unique');
  const passed = new Set<string>();
  const failed = new Set<string>();
  for (const { path, status } of results) {
    if (path.length !== 1) continue;
    const title = path[0]!;
    if (title.length <= titlePrefix.length + titleSuffix.length || !title.startsWith(titlePrefix) || !title.endsWith(titleSuffix)) continue;
    const id = title.slice(titlePrefix.length, title.length - titleSuffix.length);
    if (!expected.has(id)) {
      if (rejectUnexpected) failed.add(`unexpected ${id}`);
      continue;
    }
    if (status !== 'passed' || passed.has(id)) failed.add(id);
    else passed.add(id);
  }
  if (failed.size > 0) throw new Error(`gateway artifact runner reported failed mapped tests: ${[...failed].join(', ')}`);
  const missing = expectedIds.filter((id) => !passed.has(id));
  if (missing.length > 0) throw new Error(`gateway artifact runner did not report required mapped tests: ${missing.join(', ')}`);
  return new Set(passed);
}

export interface ScoreboardCell {
  readonly dialect: ScoreboardDialect;
  readonly providerFamily: ScoreboardProviderFamily;
  readonly catalogueModelId: string;
  readonly providerModelId: string;
  readonly feature: ScoreboardFeature;
  /** Route-only fact: it does not claim that any feature is admitted. */
  readonly routeAdmission: 'admitted' | 'unsupported_by_catalogue';
  readonly offline: EvidenceState;
  readonly client: EvidenceState;
  readonly live: EvidenceState;
  readonly runtimes: Readonly<Record<ScoreboardRuntime, EvidenceState>>;
  readonly nextAdapter: string;
}

export interface CompatibilityScoreboard {
  readonly schemaVersion: 'tokedex.compatibility-scoreboard.v1';
  readonly source: ScoreboardSource;
  readonly cells: readonly ScoreboardCell[];
}

interface CatalogueModel {
  readonly providerFamily: ScoreboardProviderFamily;
  readonly catalogueModelId: string;
  readonly providerModelId: string;
  readonly admittedDialects: ReadonlySet<ScoreboardDialect>;
}

function stateFor(source: ScoreboardSource, evidence: readonly ScoreboardEvidence[], kind: ScoreboardEvidence['kind']): EvidenceState {
  const relevant = evidence.filter((entry) => entry.kind === kind);
  if (relevant.length === 0) return 'yellow';
  if (relevant.some((entry) => !sameSource(entry.source, source))) return 'stale';
  if (relevant.every((entry) => entry.result === 'unrun')) return 'yellow';
  if (relevant.some((entry) => entry.result === 'unsupported')) return 'red';
  return relevant.some((entry) => entry.result === 'passed') ? 'green' : 'yellow';
}

function sameSource(left: ScoreboardSource, right: ScoreboardSource): boolean {
  return left.revision === right.revision
    && left.tree === right.tree
    && left.reviewedSourceDigest === right.reviewedSourceDigest
    && left.compiledConfigurationRevision === right.compiledConfigurationRevision
    && left.compiledConfigurationDigest === right.compiledConfigurationDigest;
}

function providerFamily(providerId: string): ScoreboardProviderFamily | undefined {
  return SCOREBOARD_PROVIDER_FAMILIES.find((candidate) => candidate === providerId);
}

function catalogueModels(compiled: CompiledProviderConfiguration): readonly CatalogueModel[] {
  const models = new Map<string, { providerFamily: ScoreboardProviderFamily; catalogueModelId: string; providerModelId: string; admittedDialects: Set<ScoreboardDialect> }>();
  // Start from all reviewed deployments, not public Groups: Google and a
  // deliberately unexposed model must still have target rows.
  for (const deployment of compiled.deployments) {
    const family = providerFamily(deployment.providerId);
    if (family === undefined) continue;
    const key = `${family}\0${deployment.modelId}`;
    models.set(key, { providerFamily: family, catalogueModelId: deployment.modelId, providerModelId: deployment.upstreamModelId, admittedDialects: new Set<ScoreboardDialect>() });
  }
  for (const group of compiled.deploymentGroups) {
    const dialect = SCOREBOARD_DIALECTS.find((candidate) => candidate === group.operation.clientDialectId);
    if (dialect === undefined) continue;
    for (const deploymentId of group.deploymentIds) {
      const deployment = compiled.deployments.find((candidate) => candidate.deploymentId === deploymentId);
      if (deployment === undefined) throw new Error(`compiled public Group ${group.groupId} references an unknown reviewed deployment`);
      const family = providerFamily(deployment.providerId);
      if (family === undefined) continue;
      const key = `${family}\0${deployment.modelId}`;
      const model = models.get(key);
      if (model === undefined) throw new Error(`compiled public Group ${group.groupId} references an unknown reviewed deployment`);
      if (group.enabled && group.discovery.listed) model.admittedDialects.add(dialect);
      models.set(key, model);
    }
  }
  return [...models.values()]
    .map((model) => ({ ...model, admittedDialects: new Set(model.admittedDialects) }))
    .sort((left, right) => `${left.providerFamily}\0${left.catalogueModelId}`.localeCompare(`${right.providerFamily}\0${right.catalogueModelId}`));
}

export function assertSourceMatchesCompiled(source: ScoreboardSource, compiled: CompiledProviderConfiguration): void {
  if (source.reviewedSourceDigest !== compiled.revisionInputs.reviewedSourceDigest
    || source.compiledConfigurationRevision !== compiled.revision
    || source.compiledConfigurationDigest !== compiled.contentDigest) {
    throw new Error('scoreboard source does not match the supplied compiled configuration');
  }
}

function assertEvidenceShape(source: ScoreboardSource, evidence: ScoreboardEvidence, extraCaptured?: WeakSet<object>): void {
  if (evidence.result === 'passed' && !CAPTURED_EVIDENCE.has(evidence) && !extraCaptured?.has(evidence)) throw new Error(`scoreboard evidence ${evidence.evidenceId} cannot claim green without a trusted runner capture`);
  if (!sameSource(evidence.source, source) && evidence.result === 'unsupported') throw new Error(`scoreboard evidence ${evidence.evidenceId} cannot claim unsupported for a different source`);
}

function aggregateOffline(source: ScoreboardSource, evidence: readonly ScoreboardEvidence[]): EvidenceState {
  const runtimes = SCOREBOARD_RUNTIMES.map((runtime) => stateFor(source, evidence.filter((entry) => entry.runtime === runtime), 'offline'));
  if (runtimes.some((state) => state === 'stale')) return 'stale';
  if (runtimes.some((state) => state === 'red')) return 'red';
  return runtimes.every((state) => state === 'green') ? 'green' : 'yellow';
}

export function createCompatibilityScoreboard(input: {
  readonly source: ScoreboardSource;
  readonly compiled: CompiledProviderConfiguration;
  readonly evidence?: readonly ScoreboardEvidence[];
}): CompatibilityScoreboard {
  assertSourceMatchesCompiled(input.source, input.compiled);
  const evidence = input.evidence ?? [];
  for (const entry of evidence) assertEvidenceShape(input.source, entry);
  return projectCompatibilityScoreboard(input);
}

/** Pure rendering projection. Does NOT validate evidence provenance. */
export function projectCompatibilityScoreboard(input: {
  readonly source: ScoreboardSource;
  readonly compiled: CompiledProviderConfiguration;
  readonly evidence?: readonly ScoreboardEvidence[];
}): CompatibilityScoreboard {
  const evidence = input.evidence ?? [];
  const cells: ScoreboardCell[] = [];
  for (const model of catalogueModels(input.compiled)) {
    for (const dialect of SCOREBOARD_DIALECTS) for (const feature of SCOREBOARD_FEATURES) {
      const cellEvidence = evidence.filter((entry) => entry.dialect === dialect && entry.providerFamily === model.providerFamily && entry.modelId === model.catalogueModelId && entry.feature === feature);
      const routeAdmission = model.admittedDialects.has(dialect) ? 'admitted' : 'unsupported_by_catalogue';
      // A target requirement without a configured public route is an honest
      // red, not an implicit unrun.  It stays in the report so future approved
      // exposure cannot be mistaken for pre-existing compatibility.
      const unsupported = routeAdmission === 'unsupported_by_catalogue';
      const runtimes = Object.fromEntries(SCOREBOARD_RUNTIMES.map((runtime) => [runtime, unsupported ? 'red' : stateFor(input.source, cellEvidence.filter((entry) => entry.runtime === runtime), 'offline')])) as Record<ScoreboardRuntime, EvidenceState>;
      cells.push(Object.freeze({
        dialect, providerFamily: model.providerFamily, catalogueModelId: model.catalogueModelId, providerModelId: model.providerModelId, feature, routeAdmission,
        offline: unsupported ? 'red' : aggregateOffline(input.source, cellEvidence),
        client: unsupported ? 'red' : stateFor(input.source, cellEvidence, 'client'),
        live: unsupported ? 'red' : stateFor(input.source, cellEvidence, 'live'),
        runtimes: Object.freeze(runtimes),
        nextAdapter: routeAdmission === 'admitted'
          ? 'Map an existing gateway or post-SDK boundary result to this exact feature and runtime.'
          : 'Add a reviewed catalogue exposure and trusted codec/auth/transport binding before collecting evidence.',
      }));
    }
  }
  return Object.freeze({ schemaVersion: 'tokedex.compatibility-scoreboard.v1', source: Object.freeze({ ...input.source }), cells: Object.freeze(cells) });
}

export function compatibilityScoreboardMarkdown(scoreboard: CompatibilityScoreboard): string {
  const columns = [
    'Dialect', 'Provider', 'Catalogue model', 'Provider model', 'Feature',
    'Route admission', 'Offline', 'Client', 'Live', 'SDK', 'Node', 'Docker',
    'Worker', 'Minimum next adapter',
  ];
  const stateLabel = (state: EvidenceState): string => ({
    green: '🟢 Verified',
    yellow: '🟡 Unverified',
    red: '🔴 Unsupported',
    stale: '⚪ Stale',
  })[state];
  const routeAdmissionLabel = (routeAdmission: ScoreboardCell['routeAdmission']): string =>
    routeAdmission === 'admitted'
      ? 'catalogue admitted (route only)'
      : 'unsupported by catalogue';
  const lines = [
    '# Dialect catalogue compatibility scoreboard',
    '',
    `Source: ${scoreboard.source.revision} (${scoreboard.source.tree}); reviewed source ${scoreboard.source.reviewedSourceDigest}; compiled configuration ${scoreboard.source.compiledConfigurationRevision} (${scoreboard.source.compiledConfigurationDigest}).`,
    '',
    'This snapshot compares catalogue admission and source-bound behavior by model, feature, and runtime. It does not make claims about later source revisions.',
    '',
    'Status: 🟢 Verified means source-bound boundary evidence at the reported source; 🟡 Unverified means unrun or incomplete; 🔴 Unsupported means explicitly unsupported; ⚪ Stale means evidence is for a different source. A runtime failure is not represented as Verified or Unsupported.',
    'Route admission is a catalogue route fact only; it does not verify a feature or runtime.',
    'Artifact tests select execution-path representatives. Omitted model, feature and runtime combinations remain Unverified; a representative never verifies another model.',
    '',
    `| ${columns.join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
  ];
  for (const cell of scoreboard.cells) lines.push(`| ${cell.dialect} | ${cell.providerFamily} | ${cell.catalogueModelId} | ${cell.providerModelId} | ${cell.feature} | ${routeAdmissionLabel(cell.routeAdmission)} | ${stateLabel(cell.offline)} | ${stateLabel(cell.client)} | ${stateLabel(cell.live)} | ${stateLabel(cell.runtimes.sdk)} | ${stateLabel(cell.runtimes.node)} | ${stateLabel(cell.runtimes.docker)} | ${stateLabel(cell.runtimes.worker)} | ${cell.nextAdapter} |`);
  return `${lines.join('\n')}\n`;
}
