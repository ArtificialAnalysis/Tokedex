import { isDeepStrictEqual } from "node:util";
import type {
  CompiledAuthorityDocument,
  SlugBinding,
} from "../targets/slug-bindings.ts";
import {
  compiledRoute,
  clientDialectIdForProtocol,
} from "../targets/compiled-route.ts";
import type { Scope } from "../mock/types.ts";
import { cellKey, type MatrixCell } from "./cells.ts";

export const INDEX_GROUPS_RECORD_SCOPE = "index-groups-record";
export const INDEX_GROUPS_RECORD_ENV =
  "AA_ROUTER_INTEGRATION_INDEX_GROUPS_RECORD";

export const INDEX_GROUPS_RECORD_DOLLAR_LIMITS = Object.freeze({
  freshLedger: 2,
  openai: 2,
  minimumOpenaiPrior: 0.025302,
});

export const INDEX_GROUPS_RECORD_REQUEST_BUDGETS = Object.freeze({
  // Codex can use a third request; Stirrup normally needs two.
  // Every request, including a retry or an already-recorded precursor, consumes this envelope.
  "agent-tool-turn": 3,
});

/** Reviewed recording witnesses, not routing membership or production model facts. */
export function indexGroupsRecordPlan(
  authority: Pick<CompiledAuthorityDocument, "modelGroups">,
) {
  const subjects = [
    {
      strategy: "model-group.time-per-task.v1",
      provider: "openai",
      model: "gpt-6.1-terra",
    },
  ].map((witness) => {
    const groups =
      authority.modelGroups?.filter(
        (group) =>
          group.enabled &&
          group.discovery?.listed &&
          group.modelGroupStrategy.modelGroupStrategyId === witness.strategy,
      ) ?? [];
    if (groups.length !== 1)
      throw new Error(
        `recording witness requires one installed Group for ${witness.strategy}`,
      );
    return { ...witness, slug: groups[0]!.publicModelId };
  });
  const [terra] = subjects;
  // Earlier Anthropic and curl transcript witnesses are outside this recovery envelope.
  const coordinates = [
    {
      subject: terra!,
      scenario: "agent-tool-turn",
      client: "codex-cli",
      protocol: "responses",
    },
    {
      subject: terra!,
      scenario: "agent-tool-turn",
      client: "stirrup-agent",
      protocol: "responses",
    },
  ];
  return {
    subjects: Object.freeze(subjects),
    memberBindings: Object.freeze(
      Object.fromEntries(subjects.map(({ slug, model }) => [slug, model])),
    ),
    cells: Object.freeze(
      coordinates.map(({ subject, ...coordinate }): MatrixCell => {
        const cell = { ...coordinate, slug: subject.slug, fidelity: "strict" };
        return Object.freeze({
          ...cell,
          id: cellKey(cell),
          static_limitation: undefined,
        });
      }),
    ),
  };
}

/** Resolve reviewed native witnesses to their existing own public IDs; never invent an alias. */
export function indexGroupsRecordMemberBindings(
  authority: CompiledAuthorityDocument,
) {
  const plan = indexGroupsRecordPlan(authority);
  return Object.freeze(
    Object.fromEntries(
      plan.subjects.map(({ slug, model, provider }) => {
        const protocols = [
          ...new Set(
            plan.cells
              .filter((cell) => cell.slug === slug)
              .map((cell) => cell.protocol),
          ),
        ];
        const groups = protocols.map((protocol) => {
          const matches = authority.deploymentGroups.filter(
            (group) =>
              group.enabled &&
              group.discovery?.listed &&
              !group.publicModelId.startsWith("aa/") &&
              group.clientDialectId === clientDialectIdForProtocol(protocol) &&
              group.deploymentIds.length === 1 &&
              authority.deployments.some(
                (deployment) =>
                  deployment.enabled &&
                  deployment.deploymentId === group.deploymentIds[0] &&
                  deployment.providerId === provider &&
                  deployment.upstreamModelId === model,
              ),
          );
          if (matches.length !== 1)
            throw new Error(
              `index recording witness ${model} requires exactly one own Group on ${protocol}`,
            );
          const subject = authority.modelGroups?.find(
            (group) => group.publicModelId === slug,
          );
          if (
            !subject?.clientDialects
              .find(
                (dialect) =>
                  dialect.clientDialectId ===
                  clientDialectIdForProtocol(protocol),
              )
              ?.candidates.some(
                (candidate) => candidate.groupId === matches[0]!.groupId,
              )
          )
            throw new Error(
              `index recording witness ${model} is not a member of ${slug} on ${protocol}`,
            );
          return matches[0]!;
        });
        const requestModel = groups[0]!.publicModelId;
        if (
          groups.some(
            (group, index) =>
              group.publicModelId !== requestModel ||
              compiledRoute(authority, requestModel, protocols[index]!)
                ?.groupId !== group.groupId,
          )
        )
          throw new Error(
            `index recording witness ${model} has inconsistent own public routes`,
          );
        return [slug, requestModel];
      }),
    ),
  );
}

/** Parent and child verify the same exact named stand-ins, including maker-prefixed public IDs. */
export function withIndexGroupsRecordBindings(
  source: ReadonlyMap<string, SlugBinding>,
  authority: CompiledAuthorityDocument | undefined,
  supplied: Readonly<Record<string, string>>,
) {
  if (!authority)
    throw new Error("index recording requires compiled authority");
  const expected = indexGroupsRecordMemberBindings(authority);
  if (!isDeepStrictEqual(supplied, expected))
    throw new Error("index recording member binding mismatch");
  const bindings = new Map(source);
  for (const [slug, requestModel] of Object.entries(expected))
    bindings.set(slug, { slug, kind: "stand-in", requestModel });
  return bindings;
}

/** The agent approval extension belongs only to this complete named scope. */
export function assertIndexGroupsRecordScope(scope: Scope) {
  if (
    scope.name !== INDEX_GROUPS_RECORD_SCOPE ||
    !scope.authority ||
    scope.targetKind !== "gateway-compiled" ||
    scope.matrixContract !== "ordinary" ||
    !isDeepStrictEqual(
      scope.cells,
      indexGroupsRecordPlan(scope.authority).cells,
    ) ||
    !isDeepStrictEqual(
      scope.requestBudgets,
      INDEX_GROUPS_RECORD_REQUEST_BUDGETS,
    )
  )
    throw new Error(
      "index recording scope, scenarios or budgets differ from the reviewed named plan",
    );
  const expected = withIndexGroupsRecordBindings(
    new Map(),
    scope.authority,
    scope.memberBindings,
  );
  for (const cell of scope.cells)
    if (
      !isDeepStrictEqual(scope.bindings.get(cell.slug), expected.get(cell.slug))
    )
      throw new Error("index recording member binding mismatch");
}
