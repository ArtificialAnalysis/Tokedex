import { OPENAI_COMPATIBLE_HOSTS } from "@tokedex/openai-compatible";

import { readCatalogue } from "../config/catalogue.ts";
import { compiledRoute, replayUnready } from "../targets/compiled-route.ts";
import { PROTOCOLS } from "./dimensions.ts";
import type { MatrixCell } from "./cells.ts";
import type { CompiledAuthorityDocument } from "../targets/compiled-route.ts";

export type FaultKind = (typeof FAULT_KINDS)[number];
export type FaultCell = MatrixCell & { fault: FaultKind };

const FAULT_SCENARIO = "fallback-under-fault";
const FAULT_CLIENT = "http";

/**
 * The faults a cell injects on the first member it reaches:
 * - `rate-limited`, `unavailable` and `reset` are failures a group may fall
 *   back from; the cell passes only when another member serves it;
 * - `mid-stream-reset` breaks a streamed answer after its first frame, when
 *   the answer is committed, so nothing may fall back;
 * - `refusal` is a content refusal, which no member would answer
 *   differently, so nothing may fall back either.
 */
const FAULT_KINDS = Object.freeze([
  "rate-limited",
  "unavailable",
  "reset",
  "mid-stream-reset",
  "refusal",
] as const);

const FALLBACK_FAULTS: ReadonlySet<string> = new Set([
  "rate-limited",
  "unavailable",
  "reset",
]);

/**
 * Providers whose client classifies a content refusal: OpenAI's
 * content-policy rejection (which OpenAI-compatible hosts share) and
 * Google's blocked prompt. Anthropic's client classifies none.
 */
const REFUSAL_PROVIDERS: ReadonlySet<string> = new Set([
  "openai",
  "google",
  ...OPENAI_COMPATIBLE_HOSTS.map((host) => host.providerId),
]);

type FaultTarget = {
  slug: string;
  protocol: string;
  providers: readonly string[];
  /** Native attempts one injected request makes on a member. */
  memberAttempts: number;
  /** The most native attempts one request may make across the group. */
  maxAttempts: number;
};

/**
 * The listed Deployment Groups whose members sit on different providers:
 * failing the first member leaves a real sibling on another host. Each
 * pair is one public model on one matrix protocol.
 */
function faultTargets(
  authority = readCatalogue().compiled as CompiledAuthorityDocument,
): readonly FaultTarget[] {
  const targets: FaultTarget[] = [];
  const slugs = [
    ...new Set(authority.deploymentGroups.map((group) => group.publicModelId)),
  ].sort();
  for (const slug of slugs) {
    for (const { id: protocol } of PROTOCOLS) {
      const route = compiledRoute(authority, slug, protocol);
      if (route === undefined) continue;
      if (
        !authority.deploymentGroups.some(
          (group) => group.groupId === route.groupId,
        )
      )
        continue;
      // A replay session leaves a replay-unready member unready: it can't fall back to one.
      const providers = route.deployments
        .filter((deployment) => !replayUnready(deployment))
        .map((deployment) => deployment.providerId);
      if (new Set(providers).size < 2) continue;
      // The same budget the fault run reads (run.ts): the first member's
      // native attempts, and the Group's ceiling.
      const memberAttempts =
        route.deployments[0]?.limits?.maxNativeAttempts ?? 1;
      targets.push({
        slug,
        protocol,
        providers,
        memberAttempts,
        maxAttempts:
          route.attemptCeiling ?? route.deployments.length * memberAttempts,
      });
    }
  }
  return Object.freeze(targets);
}

function faultCellId(
  cell: Pick<FaultCell, "protocol" | "slug" | "fault">,
): string {
  return [
    FAULT_SCENARIO,
    FAULT_CLIENT,
    cell.protocol,
    cell.slug,
    cell.fault,
  ].join("::");
}

function faultLimitation(target: FaultTarget, fault: FaultKind) {
  const silent = target.providers.filter(
    (provider) => !REFUSAL_PROVIDERS.has(provider),
  );
  if (fault !== "refusal" || silent.length === 0) return undefined;
  return {
    classification: "client_interface_unsupported",
    boundary: "client_pre_dispatch",
    reason: `${target.slug}'s ${silent.join(", ")} member classifies no response as a content refusal`,
    supportability: {
      eventually_supportable: false,
      confidence: "high",
      owner: "provider",
      required_change:
        "a content-refusal class in the provider client would be needed",
      semantics: "not_expressible_upstream",
    },
  };
}

/**
 * Every fault covers every target. These cells stay outside the ordinary
 * parity matrix and never change its hash.
 */
function buildFaultCells(
  authority?: CompiledAuthorityDocument,
): readonly FaultCell[] {
  const cells: FaultCell[] = [];
  for (const target of faultTargets(authority)) {
    for (const fault of FAULT_KINDS) {
      const coordinates = {
        scenario: FAULT_SCENARIO,
        client: FAULT_CLIENT,
        protocol: target.protocol,
        slug: target.slug,
        fidelity: "strict",
        fault,
      };
      cells.push(
        Object.freeze({
          ...coordinates,
          id: faultCellId(coordinates),
          static_limitation: faultLimitation(target, fault),
        }),
      );
    }
  }
  return Object.freeze(cells);
}

export {
  FALLBACK_FAULTS,
  FAULT_CLIENT,
  FAULT_KINDS,
  FAULT_SCENARIO,
  REFUSAL_PROVIDERS,
  buildFaultCells,
  faultCellId,
  faultTargets,
};
