import {
  resolveCompiledEndpoint,
  type CompiledBindingIdentity,
} from "@tokedex/engine";
import { PROVIDER_WIRES } from "@tokedex/llm-replay";
import { COMPILED_NATIVE_WIRES } from "./providers.ts";
import { signsEachRequest } from "../targets/compiled-route.ts";

/** Offline replay bindings only: never read ambient tenant values or credentials. */
// Synthetic slot values, tried in order against each slot's reviewed pattern:
// a resource label, a 32-hex account id, then an AWS region shaped value no
// real region has, so a recorder's real region always differs from it.
const SYNTHETIC_SLOT_VALUES = Object.freeze([
  "synthetic-resource",
  "0123456789abcdef0123456789abcdef",
  "zz-synthetic-1",
]);

/**
 * The tenant-slot wire bindings. Offline (no `real`), every slot gets a
 * synthetic value and only bound wires serve. For a recording, `real` holds
 * the recorder's own slot settings: the gateway still resolves the synthetic
 * value, so the real one never leaves the recorder, and each bound wire
 * records its template while forwarding the real value. A deployment whose
 * settings `real` lacks stays unbound, and the recorder refuses its requests.
 * A member that signs each request binds only when `ready` names it (a
 * session whose provider-pinned cells reach it).
 */
export function replayProviderBindings(
  deployments: readonly CompiledBindingIdentity["deployment"][],
  real?: Readonly<Record<string, string | undefined>>,
  ready: ReadonlySet<string> = new Set(),
) {
  const environment: Record<string, string> = {};
  const sensitive = new Set<string>();
  const credentials = new Set(
    deployments.map((entry) => entry.credentialResolverRef.reference),
  );
  // A recording keeps the templated seeds too: they can only match a request
  // for their literal template, so the signing hosts record as before.
  const wires = new Map(
    PROVIDER_WIRES.filter(
      (entry) => real !== undefined || !entry.upstreamBase.includes("{"),
    ).map((entry) => [
      `${entry.provider}/${entry.wire}/${entry.upstreamBase}`,
      entry,
    ]),
  );
  for (const deployment of deployments) {
    // Replay leaves a member that signs each request unready, so it binds no
    // slot: none of its settings reach a replay target (the local Worker
    // stack among them), unless a provider pin makes it ready.
    if (
      deployment.slots === undefined ||
      (signsEachRequest(deployment) && !ready.has(deployment.deploymentId))
    )
      continue;
    const refs = Object.entries(deployment.slotResolverRefs ?? {});
    if (
      real !== undefined &&
      !refs.every(([, reference]) => real[reference.reference])
    )
      continue;
    const realValues: Record<string, string> = {};
    const realSegments = new Map<string, string>();
    // A path slot's resolved segment maps back to its template segment, so the
    // reviewed seed path still matches the resolved route.
    const pathSegments = new Map<string, string>();
    for (const [name, reference] of Object.entries(
      deployment.slotResolverRefs ?? {},
    )) {
      if (
        credentials.has(reference.reference) ||
        reference.reference.startsWith("AA_ROUTER_")
      ) {
        throw new Error(
          "Replay tenant slots must not resolve credentials or runtime configuration",
        );
      }
      const slot = deployment.slots[name];
      // When none fits, endpoint resolution below refuses the first value.
      const value =
        SYNTHETIC_SLOT_VALUES.find(
          (candidate) =>
            slot !== undefined && new RegExp(slot.pattern, "u").test(candidate),
        ) ?? SYNTHETIC_SLOT_VALUES[0]!;
      environment[reference.reference] = value;
      if (real !== undefined) {
        const setting = real[reference.reference]!;
        if (
          slot === undefined ||
          !new RegExp(slot.pattern, "u").test(setting) ||
          SYNTHETIC_SLOT_VALUES.includes(setting)
        )
          throw new Error(
            `Recorder slot setting ${reference.reference} does not satisfy its reviewed pattern`,
          );
        realValues[reference.reference] = setting;
        sensitive.add(setting);
      }
      if (slot?.kind === "path-segment") {
        pathSegments.set(value, encodeURIComponent(`{${name}}`));
        if (real !== undefined)
          realSegments.set(
            encodeURIComponent(`{${name}}`),
            realValues[reference.reference]!,
          );
      }
    }
    const endpoint = resolveCompiledEndpoint(
      { tenantId: "production", deployment },
      {
        resolve: (_identity, reference) => environment[reference.reference],
      },
    );
    for (const operation of deployment.operations) {
      const wire = COMPILED_NATIVE_WIRES[operation.providerDialectId];
      const seed = PROVIDER_WIRES.find(
        (entry) =>
          entry.provider === deployment.providerId && entry.wire === wire,
      );
      if (seed === undefined)
        throw new Error(
          "No reviewed replay wire for a tenant-bound deployment",
        );
      const upstreamBase = new URL(endpoint.origin).origin;
      // Only a path that carries every resolved slot value is this account's
      // route; the literal template path itself never matches.
      const templated = (url: URL) => {
        const segments = url.pathname.split("/");
        const resolved = [...pathSegments.keys()];
        if (!resolved.every((value) => segments.includes(value)))
          return undefined;
        const template = new URL(url);
        template.pathname = segments
          .map((segment) => pathSegments.get(segment) ?? segment)
          .join("/");
        return template;
      };
      const mapSegments = (
        pathname: string,
        map: ReadonlyMap<string, string>,
      ) =>
        pathname
          .split("/")
          .map((segment) => map.get(segment) ?? segment)
          .join("/");
      // The real value appears only on the outbound request; the row keeps the template.
      const recording =
        real === undefined
          ? {}
          : {
              templatePath: (pathname: string) =>
                mapSegments(pathname, pathSegments),
              resolvePath: (pathname: string) =>
                mapSegments(pathname, realSegments),
              forwardBase: new URL(
                resolveCompiledEndpoint(
                  { tenantId: "production", deployment },
                  {
                    resolve: (_identity, reference) =>
                      realValues[reference.reference],
                  },
                ).origin,
              ).origin,
              recordedOrigin: new URL(seed.upstreamBase).origin,
              sensitiveValues: Object.values(realValues),
            };
      wires.set(`${seed.provider}/${seed.wire}/${upstreamBase}`, {
        ...seed,
        ...recording,
        upstreamBase,
        ...(pathSegments.size === 0
          ? {}
          : {
              match: (url: URL) => {
                const template = templated(url);
                return template === undefined
                  ? undefined
                  : seed.match(template);
              },
            }),
      });
    }
  }
  const providerWires = [...wires.values()];
  return {
    environment,
    providerWires,
    sensitive: [...sensitive],
    origins: new Set(
      providerWires.map((entry) => new URL(entry.upstreamBase).origin),
    ),
  };
}
