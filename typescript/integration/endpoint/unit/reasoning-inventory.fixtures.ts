import knownGaps from "../mock/recording-known-gaps.json" with { type: "json" };
import { readCatalogue } from "../config/catalogue.ts";
import { buildReasoningToolCells } from "../matrix/cells.ts";
import { OPENAI_COMPATIBLE_HOSTS } from "@tokedex/openai-compatible";
import { reasoningToolProviderRecords } from "../mock/scope.ts";
import {
  compiledRoute,
  reasoningToolSelection,
  reasoningToolRoute,
  type CompiledAuthorityDocument,
} from "../targets/compiled-route.ts";

/** Independent reviewed gap coordinates, not the replay-debt predicate's output. */
export function reasoningInventory(
  authority = readCatalogue().compiled as CompiledAuthorityDocument,
  gaps = knownGaps,
) {
  const slugs = [
    ...new Set(
      [...authority.deploymentGroups, ...(authority.modelGroups ?? [])]
        .filter((group) => group.enabled && group.discovery?.listed)
        .map((group) => group.publicModelId),
    ),
  ];
  const cells = buildReasoningToolCells(authority, slugs);
  const debtIds = slugs
    .flatMap((slug) => {
      const raw = compiledRoute(authority, slug, "chat-completions");
      if (raw === undefined) return [];
      return ["strict", "best_effort"].flatMap((fidelity) => {
        const selected = reasoningToolSelection(
          authority,
          raw,
          fidelity,
        )?.route;
        // A reviewed Chat gap does not make a mixed-native route a Chat
        // reasoning witness. Every selectable member must have replay support.
        const replayable = selected?.deployments.every(
          (member) =>
            member.providerDialectId === "openai.chat-completions" &&
            member.variants?.some(
              (variant) => variant.reasoning === "enabled",
            ) &&
            member.capabilities.includes("tools.function-roundtrip") &&
            OPENAI_COMPATIBLE_HOSTS.some(
              (host) =>
                host.providerId === member.providerId &&
                host.reasoningReplayField !== undefined,
            ),
        );
        const owesReasoning =
          replayable &&
          gaps.some(
            (gap) =>
              gap.wire === "chat-completions" &&
              ["agent-tool", "agent-post-tool"].includes(gap.key) &&
              selected?.deployments.some(
                (member) =>
                  member.providerId === gap.provider &&
                  member.upstreamModelId === gap.model,
              ),
          );
        return owesReasoning
          ? [
              [
                "agent-tool-turn",
                "curl",
                "chat-completions",
                slug,
                fidelity,
              ].join("::"),
            ]
          : [];
      });
    })
    .sort();
  const forProvider = (provider: string) =>
    cells.filter((cell) => {
      const raw = compiledRoute(authority, cell.slug, cell.protocol)!;
      const route = reasoningToolRoute(
        authority,
        raw,
        cell.fidelity,
        cell.reasoningToolEffort,
      );
      return reasoningToolProviderRecords(route, provider);
    });
  return { cells, debtIds, forProvider };
}
