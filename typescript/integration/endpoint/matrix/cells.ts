import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  OPENAI_COMPATIBLE_HOSTS,
  openAiCompatibleHost,
  type OpenAiCompatibleHost,
} from "@tokedex/openai-compatible";

import { readCatalogue } from "../config/catalogue.ts";
import {
  clientDialectIdForProtocol,
  compiledRoute,
  reasoningToolSelection,
  reasoningToolChoice,
} from "../targets/compiled-route.ts";
import { FIDELITIES, PROTOCOLS, SCENARIOS } from "./dimensions.ts";
import { staticLimitation } from "./static-limitations.ts";
import { ROUTER_SLUGS, routerSlugsWith } from "./router-coverage.ts";
import type { Coordinates } from "../report/types.ts";
import type {
  CompiledAuthorityDocument,
  CompiledAuthorityGroup,
} from "../targets/slug-bindings.ts";
import type { CompiledProviderConfiguration } from "@tokedex/provider-configuration";
import {
  AZURE_MESSAGES_HOST,
  BEDROCK_MESSAGES_HOST,
} from "@tokedex/provider-configuration/messages-hosts";
import { VERTEX_CHAT_HOST } from "@tokedex/provider-configuration/vertex-hosts";

export type MatrixCell = Coordinates & {
  id: string;
  static_limitation: ReturnType<typeof staticLimitation>;
  reasoningToolEffort?: string;
  reasoningToolAutoChoice?: true;
  reasoningToolAllowAbsentReasoning?: true;
};

export type MatrixContract = "ordinary" | "mocked";
function isCompactionScenario(scenario: string) {
  return scenario === "agent-native-compaction";
}

const GEMINI_WITNESS_SLUGS = Object.freeze([
  "google/gemini-4-carbon",
  "google/gemini-4-hydrogen",
  "google/gemini-4-neon",
  "google/gemini-helium",
]);
const GEMINI_WITNESS_CELLS = Object.freeze(
  GEMINI_WITNESS_SLUGS.flatMap((slug) => [
    `agent-tool-turn::stirrup-agent::responses::${slug}::strict`,
    `non-agent-transcript-replay::curl::chat-completions::${slug}::best_effort`,
  ]),
);

export const ASTRA_SLUG = "openai/gpt-6.3-astra";
const ASTRA_CELLS = Object.freeze([
  `agent-tool-turn::stirrup-agent::responses::${ASTRA_SLUG}::strict`,
  `non-agent-native-continuation::curl::responses::${ASTRA_SLUG}::strict`,
  `non-agent-one-shot::curl::responses::${ASTRA_SLUG}::strict`,
]);

const MATRIX_SLUGS = Object.freeze([
  "anthropic/claude-haiku-5.5",
  "google/gemini-3.8-flash",
  ...GEMINI_WITNESS_SLUGS,
  ASTRA_SLUG,
  "openai/gpt-6-luna",
  "x-ai/grok-4.7",
  ...ROUTER_SLUGS,
]);

// These are public test routes, not a second catalogue. Raw HTTP still probes
// every listed group. Repeated client/state flows use one Responses, Messages
// and Google route; compatible transports and ranked groups get the additional
// coordinates below instead of another complete client/model cross-product.
const STATE_ROUTE_SLUGS = Object.freeze([
  "openai/gpt-6-luna",
  "anthropic/claude-haiku-5.5",
  "google/gemini-3.8-flash",
]);
const COMPATIBLE_ROUTE_SLUGS = Object.freeze(["x-ai/grok-4.7"]);
const STIRRUP_AGENT_ROUTER_SLUGS = routerSlugsWith("stirrupAgentToolTurn");
const XAI_RESPONSES_BOUNDARY_CELLS = Object.freeze([
  "non-agent-transcript-replay::curl::responses::x-ai/grok-4.7::best_effort",
  "non-agent-one-shot::stirrup::responses::x-ai/grok-4.7::best_effort",
  "non-agent-transcript-replay::stirrup::responses::x-ai/grok-4.7::best_effort",
  "agent-tool-turn::stirrup-agent::responses::x-ai/grok-4.7::best_effort",
]);
function representativeCell(cell: Coordinates, hostDirect: boolean) {
  if (cell.slug === ASTRA_SLUG) return ASTRA_CELLS.includes(cellKey(cell));
  if (GEMINI_WITNESS_SLUGS.includes(cell.slug))
    return GEMINI_WITNESS_CELLS.includes(cellKey(cell));
  if (staticLimitation(cell) !== undefined) {
    // Client and protocol limitations do not depend on the chosen model or
    // fidelity. Keep each unsupported interface once, with an explicit row.
    return cell.slug === "aa/fastest" && cell.fidelity === "strict";
  }
  // Preserve every supported client/state boundary of the reviewed direct
  // hosts on each dialect that buildMatrixCells keeps for them.
  if (hostDirect) return true;
  if (XAI_RESPONSES_BOUNDARY_CELLS.includes(cellKey(cell))) return true;
  if (cell.scenario === "non-agent-one-shot" && cell.client === "curl")
    return true;
  if (cell.scenario === "non-agent-native-continuation") return true;
  if (cell.client === "stirrup") return STATE_ROUTE_SLUGS.includes(cell.slug);
  if (cell.scenario === "non-agent-transcript-replay") {
    return (
      STATE_ROUTE_SLUGS.includes(cell.slug) ||
      (COMPATIBLE_ROUTE_SLUGS.includes(cell.slug) &&
        cell.protocol === "chat-completions") ||
      (cell.slug === "aa/fastest" &&
        cell.client === "curl" &&
        cell.protocol === "chat-completions" &&
        cell.fidelity === "strict") ||
      (ROUTER_SLUGS.includes(cell.slug) && cell.protocol === "responses")
    );
  }
  if (cell.scenario === "agent-tool-turn") {
    return (
      STATE_ROUTE_SLUGS.includes(cell.slug) ||
      (cell.protocol === "responses" &&
        cell.fidelity === "strict" &&
        STIRRUP_AGENT_ROUTER_SLUGS.includes(cell.slug))
    );
  }
  if (isCompactionScenario(cell.scenario))
    return STATE_ROUTE_SLUGS.includes(cell.slug);
  return false;
}

// A host's direct Group carries a reviewed, lowercase <maker>/<model> id.
// Check the shape here. The maker may also serve its own models.
const HOST_DIRECT_ID_SHAPE = /^[^/A-Z\s]+\/[^/A-Z\s]+$/u;

const OPENAI_COMPATIBLE_PROVIDER_IDS: ReadonlySet<string> = new Set(
  OPENAI_COMPATIBLE_HOSTS.map((host) => host.providerId),
);
// A compatible host's reviewed Messages API, such as Bedrock InvokeModel, is
// not its OpenAI-compatible wire: such a member shares Groups with Anthropic.
const HOST_MESSAGES_PROVIDER_API_IDS: ReadonlySet<string> = new Set(
  [AZURE_MESSAGES_HOST, BEDROCK_MESSAGES_HOST].map(
    (host) => host.providerApiId,
  ),
);
// A compatible host whose origin's host name is a tenant template, or that
// signs each request (Azure, Bedrock Mantle), has no replay recordings: a
// replay session leaves its member unready and the Group replays through its
// other members (replayUnready). So such a member neither makes a Group a
// host's direct Group nor bars one. A path-segment template (Cloudflare's
// account) is recorded and replayed like any host. Vertex's Chat rows
// exchange their key for a token, which no recording serves.
const REPLAY_UNREADY_HOST_IDS: ReadonlySet<string> = new Set([
  ...(OPENAI_COMPATIBLE_HOSTS as readonly OpenAiCompatibleHost[])
    .filter(
      (host) =>
        host.authProfile !== undefined ||
        Object.values(host.slots ?? {}).some(
          (slot) => slot.kind === "host-label",
        ),
    )
    .map((host) => host.providerId),
  VERTEX_CHAT_HOST.providerId,
]);

function hostDirectSlugs(authority: {
  deployments: readonly (Pick<
    CompiledAuthorityDocument["deployments"][number],
    "deploymentId" | "providerId"
  > & { providerApiId?: string })[];
  deploymentGroups: readonly (Pick<
    CompiledAuthorityGroup,
    "enabled" | "discovery" | "publicModelId" | "deploymentIds" | "groupId"
  > & {
    addressable?: CompiledProviderConfiguration["deploymentGroups"][number]["addressable"];
  })[];
}): Readonly<Record<string, readonly string[]>> {
  const deployments = new Map(
    authority.deployments.map((deployment) => [
      deployment.deploymentId,
      deployment,
    ]),
  );
  const slugs = new Map<string, Set<string>>();
  for (const group of authority.deploymentGroups) {
    if (
      !group.enabled ||
      !group.discovery?.listed ||
      group.addressable === false ||
      group.publicModelId.startsWith("aa/")
    )
      continue;
    const members = group.deploymentIds.map((id) => deployments.get(id));
    const replayUnreadyMember = (member: (typeof members)[number]) =>
      member !== undefined && REPLAY_UNREADY_HOST_IDS.has(member.providerId);
    const hostMember = (member: (typeof members)[number]) =>
      member !== undefined &&
      OPENAI_COMPATIBLE_PROVIDER_IDS.has(member.providerId) &&
      !HOST_MESSAGES_PROVIDER_API_IDS.has(member.providerApiId ?? "") &&
      !replayUnreadyMember(member);
    const hosts = new Set(
      members.flatMap((member) =>
        hostMember(member) ? [member!.providerId] : [],
      ),
    );
    if (hosts.size === 0) continue;
    assert.ok(
      members.every((member) => member !== undefined),
      `direct Group ${group.groupId} references a missing deployment`,
    );
    assert.ok(
      members.every(
        (member) => hostMember(member) || replayUnreadyMember(member),
      ),
      `direct Group ${group.groupId} mixes an OpenAI-compatible host with another provider`,
    );
    assert.match(
      group.publicModelId,
      HOST_DIRECT_ID_SHAPE,
      `direct Group ${group.groupId} must carry a lowercase <maker>/<model> id`,
    );
    for (const host of hosts) {
      const provider = slugs.get(host) ?? new Set<string>();
      provider.add(group.publicModelId);
      slugs.set(host, provider);
    }
  }
  return Object.fromEntries(
    [...slugs].map(([providerId, ids]) => [providerId, [...ids].sort()]),
  );
}

function hostDirectPublicIds(
  authority: Parameters<typeof hostDirectSlugs>[0],
): readonly string[] {
  return [...new Set(Object.values(hostDirectSlugs(authority)).flat())];
}

function hostDirectDialects(
  authority: Pick<
    CompiledAuthorityDocument,
    "deployments" | "deploymentGroups"
  >,
): ReadonlyMap<string, ReadonlySet<string>> {
  const direct = new Set(hostDirectPublicIds(authority));
  const dialects = new Map<string, Set<string>>();
  for (const group of authority.deploymentGroups) {
    if (
      !direct.has(group.publicModelId) ||
      !group.enabled ||
      !group.discovery?.listed ||
      group.addressable === false
    )
      continue;
    const served = dialects.get(group.publicModelId) ?? new Set<string>();
    served.add(group.clientDialectId);
    dialects.set(group.publicModelId, served);
  }
  return dialects;
}

// A direct model's Messages or Responses Group over exactly its Chat Group's
// members reaches that same Chat route through the gateway's translation.
// Those dialects add no direct-host cells, so they need no recordings of their own.
function chatTranslatedDialects(
  groups: CompiledAuthorityDocument["deploymentGroups"],
  directDialects: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlyMap<string, ReadonlySet<string>> {
  const membersOf = (group: { deploymentIds: readonly string[] }) =>
    [...group.deploymentIds].sort().join("\0");
  const translated = new Map<string, ReadonlySet<string>>();
  for (const slug of directDialects.keys()) {
    const served = groups.filter(
      (group) =>
        group.publicModelId === slug &&
        group.enabled &&
        group.discovery?.listed &&
        group.addressable !== false,
    );
    const chat = served.find(
      (group) => group.clientDialectId === "openai.chat-completions",
    );
    if (chat === undefined) continue;
    translated.set(
      slug,
      new Set(
        served
          .filter(
            (group) => group !== chat && membersOf(group) === membersOf(chat),
          )
          .map((group) => group.clientDialectId),
      ),
    );
  }
  return translated;
}

let matrixSlugs: Readonly<Record<string, readonly string[]>> | undefined;

// Scope predicates ask once per cell, so derive the slugs once and share them
// frozen.
function hostDirectMatrixSlugs(): Readonly<Record<string, readonly string[]>> {
  matrixSlugs ??= Object.freeze(
    Object.fromEntries(
      Object.entries(hostDirectSlugs(readCatalogue().compiled)).map(
        ([providerId, ids]) => [providerId, Object.freeze([...ids])],
      ),
    ),
  );
  return matrixSlugs;
}

function sortedSlugsByProvider(
  slugs: Readonly<Record<string, readonly string[]>>,
): Record<string, readonly string[]> {
  return Object.fromEntries(
    Object.entries(slugs)
      .filter(([, ids]) => ids.length > 0)
      .map(([providerId, ids]): [string, string[]] => [
        providerId,
        [...ids].sort(),
      ])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

async function catalogueSlugs(
  authority = readCatalogue(undefined, "routes"),
  hostDirect: Readonly<Record<string, readonly string[]>> = hostDirectSlugs(
    authority,
  ),
): Promise<readonly string[]> {
  const slugs = new Set(
    [...authority.deploymentGroups, ...(authority.modelGroups ?? [])]
      .filter(
        (group) =>
          group.enabled &&
          group.discovery?.listed &&
          (group.publicModelId.startsWith("aa/") ||
            MATRIX_SLUGS.includes(group.publicModelId)),
      )
      .map((group) => group.publicModelId),
  );
  assert.deepEqual(
    [...slugs].sort(),
    [...MATRIX_SLUGS].sort(),
    "compiled authority and the endpoint matrix must cover the same public groups; each installed aa/* router needs an entry in matrix/router-coverage.ts",
  );
  assert.deepEqual(
    sortedSlugsByProvider(hostDirectSlugs(authority)),
    sortedSlugsByProvider(hostDirect),
    "compiled authority and the endpoint matrix must cover the same direct Groups of OpenAI-compatible hosts",
  );
  return Object.freeze([...MATRIX_SLUGS, ...Object.values(hostDirect).flat()]);
}

/**
 * A cell's id. A provider-pinned cell appends its pin, so the same
 * coordinates pinned to each provider are separate cells.
 */
function cellKey({
  scenario,
  client,
  protocol,
  slug,
  fidelity,
  providers,
}: Coordinates) {
  return [
    scenario,
    client,
    protocol,
    slug,
    fidelity,
    ...(providers === undefined ? [] : [`provider=${providers.join(",")}`]),
  ].join("::");
}

export const REASONING_TOOL_SCOPE = "reasoning-tool";

export function isReasoningToolCell(cell: Coordinates) {
  return (
    cell.scenario === "agent-tool-turn" &&
    cell.client === "curl" &&
    cell.protocol === "chat-completions"
  );
}

/**
 * Every request-selectable member must admit both turns on its native replay wire.
 * An aa/* router gets no cell of its own: each member's own slug carries its witness,
 * and a router's pool changes with derived membership.
 */
export function buildReasoningToolCells(
  authority: CompiledAuthorityDocument,
  slugs: readonly string[],
): readonly MatrixCell[] {
  return [...new Set(slugs)].flatMap((slug) => {
    if (slug.startsWith("aa/")) return [];
    const route = compiledRoute(authority, slug, "chat-completions");
    if (route === undefined) return [];
    return FIDELITIES.flatMap((fidelity) => {
      const selected = reasoningToolSelection(authority, route, fidelity);
      if (selected === undefined) return [];
      if (
        !selected.route.deployments.every(
          (deployment) =>
            deployment.providerDialectId === "openai.chat-completions" &&
            openAiCompatibleHost(deployment.providerId)
              ?.reasoningReplayField !== undefined &&
            deployment.variants?.some(
              (variant) => variant.reasoning === "enabled",
            ) &&
            deployment.capabilities.includes("tools.function-roundtrip"),
        )
      )
        return [];
      const { policy } = selected;
      const cell = {
        scenario: "agent-tool-turn",
        client: "curl",
        protocol: "chat-completions",
        slug,
        fidelity,
      };
      return Object.freeze({
        ...cell,
        id: cellKey(cell),
        static_limitation: undefined,
        ...(reasoningToolChoice(route) === "auto"
          ? { reasoningToolAutoChoice: true as const }
          : {}),
        ...(policy.effort === undefined
          ? {}
          : { reasoningToolEffort: policy.effort }),
        ...(policy.allowAbsentReasoning === true
          ? { reasoningToolAllowAbsentReasoning: true as const }
          : {}),
      });
    });
  });
}

async function buildMatrix({
  slugs = undefined,
  cataloguePath = undefined,
}: {
  slugs?: readonly string[];
  cataloguePath?: string;
} = {}): Promise<readonly MatrixCell[]> {
  const capture = process.env.ENDPOINT_RECORDER_CAPTURE_PLAN;
  const authority = readCatalogue(cataloguePath, "routes");
  const publicSlugs = [
    ...new Set(
      slugs ?? [
        ...(await catalogueSlugs(authority)),
        ...(capture === undefined ? [] : [JSON.parse(capture).slug as string]),
      ],
    ),
  ];
  return buildMatrixCells(authority, publicSlugs);
}

/** The same representative selection for callers with an in-memory authority. */
export function buildMatrixCells(
  authority: CompiledAuthorityDocument,
  slugs: readonly string[] = [
    ...MATRIX_SLUGS,
    ...hostDirectPublicIds(authority),
  ],
): readonly MatrixCell[] {
  const publicSlugs = [...new Set(slugs)];
  const directDialects = hostDirectDialects({
    ...authority,
    deploymentGroups: authority.deploymentGroups.filter(
      (group) =>
        publicSlugs.includes(group.publicModelId) &&
        !MATRIX_SLUGS.includes(group.publicModelId),
    ),
  });
  const translatedDialects = chatTranslatedDialects(
    authority.deploymentGroups,
    directDialects,
  );
  const cells = [];
  for (const scenario of SCENARIOS) {
    for (const client of scenario.clients) {
      for (const { id: protocol } of PROTOCOLS) {
        for (const slug of publicSlugs) {
          const dialect = clientDialectIdForProtocol(protocol);
          const unserved = directDialects.get(slug)?.has(dialect) === false;
          const translated =
            translatedDialects.get(slug)?.has(dialect) === true;
          if (unserved) continue;
          for (const fidelity of FIDELITIES) {
            const cell = {
              scenario: scenario.id,
              client,
              protocol,
              slug,
              fidelity,
            };
            if (translated) continue;
            if (!representativeCell(cell, directDialects.has(slug))) continue;
            cells.push(
              Object.freeze({
                ...cell,
                id: cellKey(cell),
                static_limitation: staticLimitation(cell),
              }),
            );
          }
        }
      }
    }
  }
  cells.push(...buildReasoningToolCells(authority, publicSlugs));
  return Object.freeze(cells);
}

function manifestHash(cells: readonly unknown[]) {
  return createHash("sha256").update(JSON.stringify(cells)).digest("hex");
}

export {
  GEMINI_WITNESS_CELLS,
  GEMINI_WITNESS_SLUGS,
  hostDirectDialects,
  FIDELITIES,
  hostDirectMatrixSlugs,
  hostDirectPublicIds,
  hostDirectSlugs,
  isCompactionScenario,
  PROTOCOLS,
  SCENARIOS,
  buildMatrix,
  catalogueSlugs,
  cellKey,
  manifestHash,
  MATRIX_SLUGS,
};
