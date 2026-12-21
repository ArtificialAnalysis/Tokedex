import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import { readCatalogue } from "../config/catalogue.ts";
import {
  cellFixtureKeys,
  cellRoute,
  compiledCellFixtures,
  resolveScope,
} from "./scope.ts";
import { catalogueSlugs } from "../matrix/cells.ts";
import { compiledWire, PROVIDER_WIRES } from "./providers.ts";
import type { Scope } from "./types.ts";
import { readCompiledAuthority } from "../targets/slug-bindings.ts";
import {
  bindCapture,
  nativeReservation,
  type CaptureBindingSelection,
} from "./capture-native.ts";
import { previewNativeCapture } from "./run-capture.ts";
import { assertProofRuntimeCurrent } from "../targets/member-proof-authority.ts";
import {
  continuationBody,
  firstReplayBody,
  oneShotBody,
} from "../scenarios/bodies.ts";
import {
  assertIndexGroupsRecordScope,
  INDEX_GROUPS_RECORD_SCOPE,
} from "../matrix/index-groups-record-cells.ts";
import { captureSourceDigest } from "./capture-approval.ts";
import { gatewayDistIdentity } from "../targets/gateway-build.ts";
import {
  boundedAgentCell,
  recordScopeEnvelope,
  recordPlanDigest,
  recordScopeWorstCase,
} from "./record-scope-approval.ts";
import { loadFixture } from "./fixtures.ts";
import { isRecord } from "../clients/types.ts";
import type { PriceCard } from "@tokedex/provider-configuration/pricing";

// Which client a recorded Responses request came from, by the tools it
// advertised: Stirrup advertises its finish tool (as classify.ts reads it),
// Codex its exec_command/write_stdin pair without one. Anything else, such
// as Copilot's bash tool, is attributed to neither.
function advertisingClient(tools: readonly unknown[]) {
  const names = tools.map((tool) =>
    isRecord(tool) ? String(tool.name ?? tool.type) : "",
  );
  if (names.includes("finish")) return "stirrup-agent";
  if (names.includes("exec_command") && names.includes("write_stdin"))
    return "codex-cli";
  return undefined;
}

/**
 * The request shapes the repository holds for a bounded agent cell's
 * client: the tool lists its own Responses recordings echo, for every model
 * and provider, since the client advertises them whatever wire the gateway
 * then sends. The other wires' fixtures keep no request, and the client
 * builds the rest.
 */
async function clientRequestShapes(cell: Scope["cells"][number]) {
  const shapes = [];
  const seen = new Set<string>();
  for (const { provider, wire } of PROVIDER_WIRES)
    if (wire === "responses")
      for (const key of cellFixtureKeys(cell)) {
        const answers = (await loadFixture({ provider, wire, key }))
          ?.responses as unknown;
        for (const [model, answer] of Object.entries(
          isRecord(answers) ? answers : {},
        )) {
          const tools =
            isRecord(answer) && isRecord(answer.body)
              ? answer.body.tools
              : undefined;
          if (
            !Array.isArray(tools) ||
            advertisingClient(tools) !== cell.client ||
            seen.has(JSON.stringify(tools))
          )
            continue;
          seen.add(JSON.stringify(tools));
          shapes.push({ provider, wire, key, model, body: { model, tools } });
        }
      }
  return shapes;
}

export function validateRecordSlugs(
  slugs: readonly string[],
  authority: Pick<NonNullable<Scope["authority"]>, "deploymentGroups">,
  scope?: Scope,
) {
  if (!slugs.length || new Set(slugs).size !== slugs.length)
    throw new Error("recorder slug list is empty or duplicated");
  if (scope?.name === INDEX_GROUPS_RECORD_SCOPE) {
    assertIndexGroupsRecordScope(scope);
    if (
      JSON.stringify(slugs) !==
      JSON.stringify([...new Set(scope.cells.map((cell) => cell.slug))])
    )
      throw new Error(
        "index recording subjects differ from the reviewed named scope",
      );
    return;
  }
  const groups = authority.deploymentGroups;
  for (const slug of slugs)
    if (
      !groups.some(
        (group) =>
          group.publicModelId === slug &&
          group.enabled &&
          group.addressable !== false &&
          group.discovery?.listed,
      )
    )
      throw new Error(
        `recorder slug is not an exact enabled public Group: ${slug}`,
      );
}

/** Keep the full reviewed matrix for stale-pin validation; explicit IDs still
 * select only the requested public Groups, never aliases or extra cells.
 */
export async function resolveRecordSelection(
  name: string,
  options: Parameters<typeof resolveScope>[1],
  slugs: readonly string[],
) {
  const authority = await readCompiledAuthority(options?.cataloguePath);
  validateRecordSlugs(slugs, authority);
  const union = [...new Set([...(await catalogueSlugs()), ...slugs])];
  const scope = await resolveScope(name, { ...options, slugs: union });
  if (options?.cellIds) return scope;
  const cellIds = scope.cells
    .filter((cell) => slugs.includes(cell.slug))
    .map((cell) => cell.id);
  return resolveScope("cells", { ...options, slugs: union, cellIds });
}

/**
 * The catalogue a record scope is planned and checked against, its prices
 * and its curl preview; each defaults to the shipped one.
 */
export type RecordScopeCatalogue = {
  cataloguePath?: string;
  prices?: ReadonlyMap<string, PriceCard>;
  previewNative?: typeof previewNativeCapture;
};

/** Fixture scenarios are not provider call counts. Encode only known requests;
 * never synthesize a provider answer to invent a continuation or agent body.
 */
export async function recordScopePreview(
  scope: Scope,
  {
    cataloguePath,
    prices,
    previewNative = previewNativeCapture,
  }: RecordScopeCatalogue = {},
) {
  const fixtures = compiledCellFixtures(scope, { recording: true });
  const catalogue = readCatalogue(cataloguePath);
  let checkedRuntime = false;
  let worstCase: ReturnType<typeof recordScopeWorstCase> | undefined;
  let worstCaseUnbounded: string | undefined;
  try {
    worstCase = scope.recordBounds
      ? recordScopeWorstCase(scope, prices)
      : undefined;
  } catch (error) {
    // Approval refuses it too; the plan says why.
    worstCaseUnbounded = (error as Error).message;
  }
  const cells = [];
  for (const cell of scope.cells) {
    const route = cellRoute(scope, cell);
    const binding = scope.bindings.get(cell.slug);
    const knownNativeRequests: {
      providerHost: string;
      providerPath: string;
      reservation: ReturnType<typeof nativeReservation>;
    }[] = [];
    let exact = false;
    let unresolved: string | null =
      scope.name === INDEX_GROUPS_RECORD_SCOPE &&
      cell.scenario === "agent-tool-turn"
        ? "The real agent constructs its first request from client/runtime context; later bodies depend on actual provider responses. Every actual native body is held before forwarding. No exemplar is an exact paid-body prediction."
        : "Provider-dependent scenario: exact native bodies and reservations are unresolved";
    if (
      scope.targetKind === "gateway-compiled" &&
      cell.client === "curl" &&
      cell.fidelity === "strict" &&
      [
        "non-agent-one-shot",
        "non-agent-native-continuation",
        ...(scope.name === INDEX_GROUPS_RECORD_SCOPE
          ? ["non-agent-transcript-replay"]
          : []),
      ].includes(cell.scenario)
    ) {
      try {
        const group = catalogue.compiled.deploymentGroups.find(
          (group) => group.groupId === route?.groupId,
        );
        const member = catalogue.compiled.deployments.find(
          (member) => member.deploymentId === group?.deploymentIds[0],
        );
        if (!group || !member)
          throw new Error("no exact public Group/deployment binding");
        const selection: CaptureBindingSelection = {
          groupId: group.groupId,
          deploymentId: member.deploymentId,
          witness: {
            provider: member.providerId,
            model: member.upstreamModelId,
            dialect: group.clientDialectId,
          },
          atom: [
            singleWireOperation(group).operationId,
            singleWireOperation(group).nativeOperationId,
            "basic-response",
            {},
          ],
        };
        const native = bindCapture(catalogue.compiled, selection);
        if (!checkedRuntime) {
          await assertProofRuntimeCurrent(catalogue);
          checkedRuntime = true;
        }
        const executionCell =
          binding !== undefined && binding.kind !== "unbound"
            ? { ...cell, slug: binding.requestModel }
            : cell;
        native.body =
          cell.scenario === "non-agent-one-shot"
            ? oneShotBody(executionCell)
            : cell.scenario === "non-agent-transcript-replay"
              ? firstReplayBody(executionCell)
              : continuationBody(executionCell);
        const { exchange, plannedCall } = await previewNative(
          selection,
          native,
        );
        knownNativeRequests.push({
          providerHost: exchange.host,
          providerPath: exchange.path,
          reservation: nativeReservation(plannedCall, prices),
        });
        exact = cell.scenario === "non-agent-one-shot";
        unresolved = exact
          ? null
          : "First native request is exact; second body depends on the real provider response/continuation state and is not simulated. Exchange bounds are predictions, not a spend authorization.";
      } catch (error) {
        unresolved = `Native planning refused: ${(error as Error).message}`;
      }
    }
    cells.push({
      cellId: cell.id,
      publicModelId: cell.slug,
      requestModel: binding?.kind === "unbound" ? null : binding?.requestModel,
      groupId: route?.groupId ?? null,
      nativeAttemptCeilingPerRequest: route?.attemptCeiling ?? null,
      exact,
      unresolved,
      plannedProviderForwards: exact ? 1 : null,
      reservationUsd: exact ? knownNativeRequests[0].reservation.holdUsd : null,
      ...(scope.recordBounds === undefined
        ? {}
        : {
            worstCaseUsd:
              worstCase?.find((entry) => entry.cellId === cell.id)?.usd ?? null,
            ...(worstCaseUnbounded === undefined ? {} : { worstCaseUnbounded }),
            ...(boundedAgentCell(scope, cell)
              ? {
                  requestShapes: await clientRequestShapes(cell),
                }
              : {}),
          }),
      knownNativeRequests,
      dispositions: [...(scope.families.get(cell.id) ?? [])],
      deployments:
        route?.deployments.map((deployment) => ({
          deploymentId: deployment.deploymentId,
          model: deployment.upstreamModelId,
          ...compiledWire(deployment),
        })) ?? [],
      fixtureCoordinates: fixtures
        .filter((need) => need.cellId === cell.id)
        .map(({ model, tuple }) => ({ model, ...tuple })),
    });
  }
  const exact = cells.every((cell) => cell.exact);
  return {
    scope: scope.name,
    sourceDigest: await captureSourceDigest(),
    gatewayDistDigest: await gatewayDistIdentity(),
    catalogueDigest: recordPlanDigest(catalogue.compiled),
    envelope: recordScopeEnvelope(scope),
    target: scope.targetKind,
    exact,
    actualProviderForwards: 0,
    plannedProviderForwards: exact ? cells.length : null,
    predictedExchangeRange: scope.exchangeRange,
    reservationUsd: exact
      ? cells.reduce((sum, cell) => sum + (cell.reservationUsd ?? 0), 0)
      : null,
    planningMode:
      "local HTTP for deterministic native requests only; zero external provider forwards, credentials or ledger access",
    authorizedForLive: false,
    cells,
  };
}
