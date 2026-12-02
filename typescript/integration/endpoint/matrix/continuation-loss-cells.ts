import { FIDELITIES, PROTOCOLS } from "./dimensions.ts";
import type { MatrixCell } from "./cells.ts";
import { routerSlugsWith } from "./router-coverage.ts";
import stateModels from "../mock/continuation-loss-state-models.json" with { type: "json" };

export const CONTINUATION_LOSS_SCENARIO = "continuation-loss";
export const CONTINUATION_LOSS_CLIENT = "http";

/** What `continuationLossStateModels` reads of a compiled authority. */
export type ContinuationLossStateAuthority = {
  readonly deploymentGroups: readonly {
    readonly publicModelId: string;
    readonly clientDialectId: string;
    readonly enabled: boolean;
    readonly discovery: { readonly listed: boolean };
    readonly addressable?: boolean;
    readonly deploymentIds: readonly string[];
    readonly operation: { readonly providerDialectId: string };
    readonly capabilities: readonly string[];
  }[];
  readonly deployments: readonly {
    readonly deploymentId: string;
    readonly providerTenantId: string;
    readonly credentialResolverRef: unknown;
  }[];
};

const STATE_DIALECTS = Object.freeze([
  "openai.chat-completions",
  "openai.responses",
  "anthropic.messages",
]);

/**
 * The models whose signed thinking survives a lost continuation: listed on
 * every client dialect onto Anthropic Messages, with signed reasoning state,
 * and every member of their Groups on one credential. The engine refuses a
 * strict signed continuation whose router-held state is gone when a Group
 * could send it to another credential, so a host joining a model's Group
 * (another Claude host) moves the thinking cells to the next such model. The
 * first two by public id, so the cells keep two independent subjects.
 */
export function continuationLossStateModels(
  compiled: ContinuationLossStateAuthority,
): readonly string[] {
  const credential = new Map(
    compiled.deployments.map((deployment) => [
      deployment.deploymentId,
      JSON.stringify([
        deployment.providerTenantId,
        deployment.credentialResolverRef,
      ]),
    ]),
  );
  const listed = compiled.deploymentGroups.filter(
    (group) =>
      group.enabled &&
      group.discovery.listed &&
      group.addressable !== false &&
      !group.publicModelId.startsWith("aa/"),
  );
  const qualifies = (model: string) => {
    const groups = STATE_DIALECTS.map((dialect) =>
      listed.filter(
        (group) =>
          group.publicModelId === model && group.clientDialectId === dialect,
      ),
    );
    if (groups.some((matches) => matches.length !== 1)) return false;
    const [chat, responses, messages] = groups.map((matches) => matches[0]!);
    const members = [chat!, responses!, messages!].flatMap(
      (group) => group.deploymentIds,
    );
    return (
      [chat!, responses!, messages!].every(
        (group) => group.operation.providerDialectId === "anthropic.messages",
      ) &&
      messages!.capabilities.includes("reasoning.signed-state") &&
      new Set(members.map((id) => credential.get(id) ?? id)).size === 1
    );
  };
  return Object.freeze(
    [...new Set(listed.map((group) => group.publicModelId))]
      .filter(qualifies)
      .sort()
      .slice(0, 2),
  );
}

/**
 * The reviewed thinking-state models: `continuationLossStateModels` of the
 * shipped catalogue, committed beside the endpoint suite's other reviewed
 * inventories and held to the catalogue by `unit/replay-fixtures.test.ts`.
 */
export const CONTINUATION_LOSS_STATE_MODELS: readonly string[] = Object.freeze([
  ...stateModels,
]);
export const CONTINUATION_LOSS_SLUGS = Object.freeze([
  ...new Set([
    "openai/gpt-6-luna",
    "anthropic/claude-haiku-5.5",
    "google/gemini-3.8-flash",
    ...CONTINUATION_LOSS_STATE_MODELS,
    ...routerSlugsWith("continuationLoss"),
  ]),
]);
export const CONTINUATION_LOSS_MODES = Object.freeze([
  "delayed",
  "restart",
  "config-change",
  "model-switch",
] as const);

export type ContinuationLossMode = (typeof CONTINUATION_LOSS_MODES)[number];
/** One of `total` continuation-loss shards, as `index/total` (1-based). */
export type ContinuationLossShard = `${number}/${number}`;
export type ContinuationLossCell = MatrixCell & {
  loss: ContinuationLossMode;
  state?: "thinking";
};

export function continuationLossCellId(
  cell: Pick<
    ContinuationLossCell,
    "protocol" | "slug" | "fidelity" | "loss" | "state"
  >,
) {
  return [
    CONTINUATION_LOSS_SCENARIO,
    CONTINUATION_LOSS_CLIENT,
    cell.protocol,
    cell.slug,
    cell.fidelity,
    cell.loss,
    ...(cell.state === undefined ? [] : [cell.state]),
  ].join("::");
}

export function buildContinuationLossCells(
  slugs: readonly string[] = CONTINUATION_LOSS_SLUGS,
): readonly ContinuationLossCell[] {
  const plain = PROTOCOLS.flatMap(({ id: protocol }) =>
    slugs.flatMap((slug) =>
      FIDELITIES.flatMap((fidelity) =>
        CONTINUATION_LOSS_MODES.map((loss) => {
          const coordinate = { protocol, slug, fidelity, loss };
          return Object.freeze({
            ...coordinate,
            scenario: CONTINUATION_LOSS_SCENARIO,
            client: CONTINUATION_LOSS_CLIENT,
            id: continuationLossCellId(coordinate),
            static_limitation: undefined,
          });
        }),
      ),
    ),
  );
  const state = CONTINUATION_LOSS_STATE_MODELS.flatMap((slug) =>
    FIDELITIES.flatMap((fidelity) =>
      CONTINUATION_LOSS_MODES.map((loss) => {
        const coordinate = {
          protocol: "messages",
          slug,
          fidelity,
          loss,
          state: "thinking" as const,
        };
        return Object.freeze({
          ...coordinate,
          scenario: CONTINUATION_LOSS_SCENARIO,
          client: CONTINUATION_LOSS_CLIENT,
          id: continuationLossCellId(coordinate),
          static_limitation: undefined,
        });
      }),
    ),
  );
  return Object.freeze([...plain, ...state]);
}

/** A shard's 1-based index and total, or undefined when it is not `index/total`. */
export function continuationLossShardParts(shard: string) {
  const match = /^([1-9]\d{0,2})\/([1-9]\d{0,2})$/u.exec(shard);
  if (match === null) return undefined;
  const [index, total] = [Number(match[1]), Number(match[2])];
  return index <= total ? { index, total } : undefined;
}

/**
 * Split the complete lifecycle inventory while preserving each shard's matrix
 * order. Cells sharing a protocol, slug, fidelity and state stay together, and
 * those bundles are dealt to the shards in turn.
 */
export function selectContinuationLossShard(
  cells: readonly MatrixCell[],
  shard: ContinuationLossShard,
): readonly MatrixCell[] {
  const parts = continuationLossShardParts(shard);
  if (parts === undefined) {
    throw new Error(
      "continuation-loss shard must be index/total, with 1 <= index <= total",
    );
  }
  const inventory = buildContinuationLossCells();
  const expected = new Set(inventory.map((cell) => cell.id));
  const actual = new Set(cells.map((cell) => cell.id));
  if (
    actual.size !== cells.length ||
    actual.size !== expected.size ||
    [...actual].some((id) => !expected.has(id))
  ) {
    throw new Error(
      "continuation-loss shards require the complete unique cell inventory",
    );
  }
  const bundles = new Map<string, number>();
  const assignments = new Map(
    inventory.map((cell) => {
      const bundle = JSON.stringify([
        cell.protocol,
        cell.slug,
        cell.fidelity,
        cell.state,
      ]);
      if (!bundles.has(bundle)) bundles.set(bundle, bundles.size % parts.total);
      return [cell.id, bundles.get(bundle)!];
    }),
  );
  const partitions = Array.from({ length: parts.total }, (_, index) =>
    cells.filter((cell) => assignments.get(cell.id) === index),
  );
  const selected = partitions.flat().map((cell) => cell.id);
  if (
    partitions.some((partition) => partition.length === 0) ||
    selected.length !== expected.size ||
    new Set(selected).size !== expected.size ||
    selected.some((id) => !expected.has(id))
  ) {
    throw new Error(
      "continuation-loss shards must select every cell exactly once",
    );
  }
  return parts.total === 1 ? cells : partitions[parts.index - 1]!;
}
