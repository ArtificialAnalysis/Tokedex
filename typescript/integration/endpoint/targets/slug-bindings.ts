import { readCatalogue } from "../config/catalogue.ts";
import { CATALOGUE_PATH } from "../config/paths.ts";
import { EndpointIntegrationError } from "../errors.ts";

import {
  CLIENT_DIALECT_IDS_BY_PROTOCOL,
  admittedFidelityPolicy,
  compiledRoute,
  modelGroupCandidates,
  clientDialectIdForProtocol,
  type CompiledAuthorityDocument,
} from "./compiled-route.ts";
import type { TargetKind } from "./types.ts";

export type {
  CompiledAuthorityDeployment,
  CompiledAuthorityDocument,
  CompiledAuthorityGroup,
  CompiledAuthorityModelGroup,
  CompiledRoute,
  CompiledRouteDeployment,
} from "./compiled-route.ts";

export type SlugSource = (typeof SLUG_SOURCES)[number];
/**
 * How one matrix slug reaches a target. `sealed` sends the slug itself;
 * `stand-in` sends one member's own model in its place (a
 * record run of a ModelGroup's members, see withMemberBindings); an
 * `unbound` slug has nothing to send on that target.
 */
export type SlugBinding =
  | {
      slug: string;
      kind: "sealed" | "stand-in";
      requestModel: string;
    }
  | { slug: string; kind: "unbound"; reason: string };

const SLUG_SOURCES = Object.freeze(["compiled-authority"] as const);

const SLUG_SOURCE_ENV = "AA_ROUTER_INTEGRATION_SLUG_SOURCE";

async function readCompiledAuthority(
  path = CATALOGUE_PATH,
): Promise<CompiledAuthorityDocument> {
  return readCatalogue(path, "routes");
}

function sealed(authority: CompiledAuthorityDocument, slug: string) {
  return Object.keys(CLIENT_DIALECT_IDS_BY_PROTOCOL).some(
    (protocol) => compiledRoute(authority, slug, protocol) !== undefined,
  );
}

/** Bind every matrix slug for one slug source. */
function slugBindings(
  source: SlugSource,
  slugs: readonly string[],
  authority: CompiledAuthorityDocument,
): ReadonlyMap<string, SlugBinding> {
  if (source !== "compiled-authority") {
    throw new EndpointIntegrationError(
      "slug bindings require compiled-authority",
    );
  }
  if (authority === undefined) {
    throw new EndpointIntegrationError(
      "the compiled-authority slug source needs compiled authority",
    );
  }
  const bindings = new Map<string, SlugBinding>();
  for (const slug of slugs) {
    if (sealed(authority, slug)) {
      bindings.set(slug, { slug, kind: "sealed", requestModel: slug });
      continue;
    }
    bindings.set(slug, {
      slug,
      kind: "unbound",
      reason: `${slug} has no compiled group`,
    });
  }
  return bindings;
}

/**
 * Compiled authority is the only slug source for every supported target.
 * `AA_ROUTER_INTEGRATION_SLUG_SOURCE` may name the matching one.
 */
function slugSourceFor(
  targetKind: TargetKind,
  environment: NodeJS.ProcessEnv = process.env,
): SlugSource {
  const configured = environment[SLUG_SOURCE_ENV]?.trim();
  if (!configured) return "compiled-authority";
  if (!SLUG_SOURCES.includes(configured as SlugSource)) {
    throw new EndpointIntegrationError(
      `${SLUG_SOURCE_ENV} must be one of ${SLUG_SOURCES.join(", ")}; the ${configured} slug source does not apply to the ${targetKind} target`,
    );
  }
  return configured as SlugSource;
}

/** Bindings for a target kind, always admitted through compiled authority. */
async function targetSlugBindings(
  targetKind: TargetKind,
  slugs: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
  cataloguePath = CATALOGUE_PATH,
) {
  const source = slugSourceFor(targetKind, environment);
  const authority = await readCompiledAuthority(cataloguePath);
  return {
    authority,
    bindings: slugBindings(source, slugs, authority),
    source,
  };
}

const MEMBER_BINDINGS_ENV = "AA_ROUTER_INTEGRATION_MEMBER_BINDINGS";

/**
 * Bindings with each named slug bound to one member model's own Groups: a
 * record run of a ModelGroup's members addresses each member directly,
 * since the group's own strategy picks among them. Refused unless
 * the member has a compiled group of its own on every protocol listed.
 */
function withMemberBindings(
  bindings: ReadonlyMap<string, SlugBinding>,
  authority: CompiledAuthorityDocument | undefined,
  members: Readonly<Record<string, string>>,
  protocols: readonly string[] = Object.keys(CLIENT_DIALECT_IDS_BY_PROTOCOL),
): ReadonlyMap<string, SlugBinding> {
  const entries = Object.entries(members);
  if (entries.length === 0) return bindings;
  if (authority === undefined) {
    throw new EndpointIntegrationError(
      "member bindings address compiled groups and need compiled authority",
    );
  }
  const bound = new Map(bindings);
  for (const [slug, model] of entries) {
    for (const protocol of protocols) {
      // A ModelGroup resolves too; a member's own Groups serve only it.
      const route = compiledRoute(authority, model, protocol);
      if (
        route === undefined ||
        route.deployments.some(
          (deployment) => deployment.upstreamModelId !== model,
        )
      ) {
        throw new EndpointIntegrationError(
          `${model} has no compiled group of its own on ${clientDialectIdForProtocol(protocol)}`,
        );
      }
    }
    bound.set(slug, { slug, kind: "stand-in", requestModel: model });
  }
  return bound;
}

/** The member bindings the record orchestrator hands a run, if any. */
function memberBindingsFrom(environment: NodeJS.ProcessEnv) {
  const raw = environment[MEMBER_BINDINGS_ENV]?.trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    Object.values(parsed).some((model) => typeof model !== "string")
  ) {
    throw new EndpointIntegrationError(
      `${MEMBER_BINDINGS_ENV} must map slugs to member model ids`,
    );
  }
  return parsed as Readonly<Record<string, string>>;
}

export {
  MEMBER_BINDINGS_ENV,
  CLIENT_DIALECT_IDS_BY_PROTOCOL,
  admittedFidelityPolicy,
  SLUG_SOURCES,
  SLUG_SOURCE_ENV,
  compiledRoute,
  memberBindingsFrom,
  modelGroupCandidates,
  clientDialectIdForProtocol,
  readCompiledAuthority,
  slugBindings,
  slugSourceFor,
  targetSlugBindings,
  withMemberBindings,
};
