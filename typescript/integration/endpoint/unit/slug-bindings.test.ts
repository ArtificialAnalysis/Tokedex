import { memberSlice } from "@tokedex/provider-configuration/group-operations";
import assert from "node:assert/strict";
import { test } from "vitest";

import { TEST_CATALOGUE_PATH } from "../config/paths.ts";
import { catalogueSlugs } from "../matrix/cells.ts";
import { compiledWire } from "../mock/providers.ts";
import { uncoveredGroups } from "../mock/recording-cover-policy.ts";
import {
  MEMBER_BINDINGS_ENV,
  compiledRoute,
  memberBindingsFrom,
  readCompiledAuthority,
  slugBindings,
  slugSourceFor,
  type SlugSource,
  withMemberBindings,
} from "../targets/slug-bindings.ts";

import { fixtureValue } from "./fixture-values.ts";
import * as pureRoutes from "../targets/compiled-route.ts";
import * as nodeBindings from "../targets/slug-bindings.ts";

const SLUGS = await catalogueSlugs();
const AUTHORITY = await readCompiledAuthority();
test("shared Group member facts do not lend sibling tools or reasoning efforts", () => {
  const binding = (behaviorContractId: string, values: string[]) => ({
    behaviorContractId,
    parameterBindings:
      values.length === 0
        ? []
        : [
            {
              parameterId: "reasoning.effort",
              parameterDomainId: values.join("-"),
            },
          ],
  });
  const tools = binding("fixture.tools", []);
  const publicEffort = binding("fixture.effort", ["none", "high"]);
  const authority: pureRoutes.CompiledAuthorityDocument = {
    behaviorContractDefinitions: [
      {
        behaviorContractId: tools.behaviorContractId,
        capabilityId: "tools.function-roundtrip",
      },
      {
        behaviorContractId: publicEffort.behaviorContractId,
        capabilityId: "reasoning.control",
      },
    ],
    parameterDomainDefinitions: [["none", "high"], ["none"], ["high"]].map(
      (values) => ({
        parameterDomainId: values.join("-"),
        domain: { kind: "enum", values },
      }),
    ),
    deploymentGroups: [
      {
        groupId: "fixture-shared",
        enabled: true,
        discovery: { listed: true },
        publicModelId: "fixture/shared",
        clientDialectId: "openai.chat-completions",
        deploymentIds: ["text", "tools"],
        capabilities: ["tools.function-roundtrip", "reasoning.control"],
        operations: [
          {
            operationId: "chat.completions",
            providerDialectId: "openai.chat-completions",
            effectiveBehaviorBindings: [tools, publicEffort],
          },
        ],
      },
    ],
    deployments: ["text", "tools"].map((id) => ({
      deploymentId: id,
      enabled: true,
      providerId: "fixture",
      upstreamModelId: id,
      operations: [
        {
          operationId: "chat.completions",
          providerDialectId: "openai.chat-completions",
          effectiveBehaviorBindings: [
            binding("fixture.effort", id === "text" ? ["none"] : ["high"]),
            ...(id === "tools" ? [tools] : []),
          ],
        },
      ],
    })),
  };
  const route = pureRoutes.compiledRoute(
    authority,
    "fixture/shared",
    "chat-completions",
  )!;
  assert.deepEqual(
    route.deployments.map((member) => [
      member.upstreamModelId,
      member.capabilities,
      member.reasoningEffortValues,
    ]),
    [
      ["text", ["reasoning.control"], ["none"]],
      ["tools", ["tools.function-roundtrip", "reasoning.control"], ["high"]],
    ],
  );
  publicEffort.parameterBindings[0]!.parameterDomainId = "none";
  assert.deepEqual(
    pureRoutes
      .compiledRoute(authority, "fixture/shared", "chat-completions")!
      .deployments.map((member) => member.reasoningEffortValues),
    [["none"], []],
  );
  authority.deploymentGroups[0]!.capabilities = [];
  assert.ok(
    pureRoutes
      .compiledRoute(authority, "fixture/shared", "chat-completions")!
      .deployments.every((member) => member.capabilities.length === 0),
  );
  authority.deployments[0]!.operations[0]!.operationId = "fixture.other";
  assert.throws(
    () =>
      pureRoutes.compiledRoute(authority, "fixture/shared", "chat-completions"),
    /compiled group fixture-shared deployment text is missing operation chat.completions/u,
  );
});
test("hidden deployment groups are not public capture routes", async () => {
  const authority = structuredClone(
    await readCompiledAuthority(TEST_CATALOGUE_PATH),
  );
  const group = fixtureValue(
    authority.deploymentGroups.find(
      (entry) =>
        entry.enabled &&
        entry.discovery?.listed &&
        entry.clientDialectId === "openai.chat-completions",
    ),
  );
  authority.deploymentGroups = [group];
  authority.modelGroups = [];
  assert.ok(compiledRoute(authority, group.publicModelId, "chat-completions"));
  group.addressable = false;
  assert.equal(
    compiledRoute(authority, group.publicModelId, "chat-completions"),
    undefined,
  );
});
test("Node bindings reexport the Web-safe compiled route implementation", () => {
  for (const name of [
    "CLIENT_DIALECT_IDS_BY_PROTOCOL",
    "admittedFidelityPolicy",
    "compiledRoute",
    "modelGroupCandidates",
    "clientDialectIdForProtocol",
  ] as const) {
    assert.equal(nodeBindings[name], pureRoutes[name], name);
  }
});

test("retired slug sources cannot be interpreted as compiled bindings", () => {
  assert.throws(
    () =>
      slugBindings(
        "legacy-catalogue" as unknown as SlugSource,
        SLUGS,
        AUTHORITY,
      ),
    /require compiled-authority/u,
  );
});
test("compiled authority seals every catalogue slug and binds nothing else", () => {
  const bindings = slugBindings(
    "compiled-authority",
    [...SLUGS, "aa/unsealed"],
    AUTHORITY,
  );
  for (const slug of SLUGS) {
    assert.deepEqual(bindings.get(slug), {
      slug,
      kind: "sealed",
      requestModel: slug,
    });
  }
  assert.deepEqual(bindings.get("aa/unsealed"), {
    slug: "aa/unsealed",
    kind: "unbound",
    reason: "aa/unsealed has no compiled group",
  });
});

test("compiled authority is the only supported slug source", () => {
  for (const target of [
    "worker",
    "gateway",
    "worker-compiled",
    "gateway-compiled",
  ] as const) {
    assert.equal(slugSourceFor(target, {}), "compiled-authority");
    assert.throws(
      () =>
        slugSourceFor(target, {
          AA_ROUTER_INTEGRATION_SLUG_SOURCE: "legacy-catalogue",
        }),
      new RegExp(`does not apply to the ${target} target`, "u"),
    );
  }
  assert.equal(
    slugSourceFor("gateway-compiled", {
      AA_ROUTER_INTEGRATION_SLUG_SOURCE: "compiled-authority",
    }),
    "compiled-authority",
  );
  assert.throws(
    () =>
      slugSourceFor("gateway", {
        AA_ROUTER_INTEGRATION_SLUG_SOURCE: "legacy-catalogue",
      }),
    /does not apply to the gateway target/u,
  );
  // Every single-model aa/* id is sealed, so no stand-in source remains.
  assert.throws(
    () =>
      slugSourceFor("gateway-compiled", {
        AA_ROUTER_INTEGRATION_SLUG_SOURCE: "stand-in",
      }),
    /must be one of/u,
  );
  assert.throws(
    () =>
      slugSourceFor("worker-compiled", {
        AA_ROUTER_INTEGRATION_SLUG_SOURCE: "legacy-catalogue",
      }),
    /does not apply to the worker-compiled target/u,
  );
  assert.throws(
    () =>
      slugSourceFor("gateway-compiled", {
        AA_ROUTER_INTEGRATION_SLUG_SOURCE: "catalogue",
      }),
    /must be one of/u,
  );
});

// What the tests expect, stated from the authority's Groups and ModelGroups
// apart from compiledRoute and compiledWire: each provider dialect's loopback
// wire, and each matrix protocol's client dialect.
const WIRE_OF: Readonly<Record<string, string>> = {
  "anthropic.messages": "messages",
  "google.generate-content": "generate-content",
  "openai.chat-completions": "chat-completions",
  "openai.responses": "responses",
};
const DIALECT_OF: Readonly<Record<string, string>> = {
  "chat-completions": "openai.chat-completions",
  messages: "anthropic.messages",
  responses: "openai.responses",
};
const PROTOCOLS = Object.keys(DIALECT_OF);
const isListed = (group: {
  enabled: boolean;
  discovery?: { listed?: boolean };
}) => group.enabled && group.discovery?.listed === true;
const enabledDeployments = (
  group: (typeof AUTHORITY.deploymentGroups)[number],
) =>
  group.deploymentIds
    .map((id) => {
      const deployment = AUTHORITY.deployments.find(
        (entry) => entry.deploymentId === id,
      );
      assert.ok(deployment, id);
      return deployment;
    })
    .filter((deployment) => deployment.enabled);
const declaredGroup = (slug: string, protocol: string) =>
  AUTHORITY.deploymentGroups.find(
    (group) =>
      isListed(group) &&
      group.publicModelId === slug &&
      group.clientDialectId === DIALECT_OF[protocol],
  );
const largestWindow = (
  deployments: readonly { limits?: { contextWindowTokens?: number } }[],
) => {
  const windows = deployments.map(
    (deployment) => deployment.limits?.contextWindowTokens,
  );
  return windows.length > 0 &&
    windows.every((window) => typeof window === "number")
    ? Math.max(...windows)
    : undefined;
};

test("each compiled route emits its own group's native wire per dialect", () => {
  const wires = new Set<string>();
  const uncovered = new Set(
    uncoveredGroups(AUTHORITY.deploymentGroups).map((group) => group.groupId),
  );
  for (const group of AUTHORITY.deploymentGroups) {
    const protocol = PROTOCOLS.find(
      (id) => DIALECT_OF[id] === group.clientDialectId,
    );
    if (!isListed(group) || protocol === undefined) continue;
    if (declaredGroup(group.publicModelId, protocol) !== group) continue;
    const route = compiledRoute(AUTHORITY, group.publicModelId, protocol);
    assert.ok(route !== undefined, `${group.publicModelId} on ${protocol}`);
    assert.equal(route.groupId, group.groupId);
    const unserved = group.operations.filter(
      (slice) => WIRE_OF[slice.providerDialectId] === undefined,
    );
    // A provider wire the double does not serve is named, with its reason, by the cover.
    if (unserved.length > 0 && uncovered.has(group.groupId)) continue;
    assert.deepEqual(unserved, []);
    for (const slice of group.operations)
      wires.add(WIRE_OF[slice.providerDialectId]!);
    // Every provider records as itself, compatible hosts included.
    assert.deepEqual(
      route.deployments.map((deployment) => ({
        deploymentId: deployment.deploymentId,
        ...compiledWire(deployment),
        model: deployment.upstreamModelId,
      })),
      enabledDeployments(group).map((deployment) => ({
        deploymentId: deployment.deploymentId,
        provider: deployment.providerId,
        wire: WIRE_OF[memberSlice(group, deployment).providerDialectId],
        model: deployment.upstreamModelId,
      })),
      group.groupId,
    );
  }
  assert.deepEqual([...wires].sort(), Object.values(WIRE_OF).sort());
  assert.throws(
    () =>
      compiledWire({
        providerId: "xai",
        providerDialectId: "anthropic.messages",
      }),
    /no loopback double/u,
  );
});

test("the curated native Groups route their declared members, strategy and ceiling on every dialect", () => {
  for (const slug of [
    "anthropic/claude-haiku-5.5",
    "google/gemini-3.8-flash",
    "openai/gpt-6-luna",
  ]) {
    for (const protocol of PROTOCOLS) {
      const group = declaredGroup(slug, protocol);
      assert.ok(group, `${slug} on ${protocol}`);
      const deployments = enabledDeployments(group);
      assert.ok(deployments.length > 0, `${slug} on ${protocol}`);
      const route = compiledRoute(AUTHORITY, slug, protocol);
      assert.ok(route !== undefined, `${slug} on ${protocol}`);
      assert.deepEqual(
        {
          attemptCeiling: route.attemptCeiling,
          contextWindowTokens: route.contextWindowTokens,
          strategy: route.strategy,
          members: route.deployments.map((deployment) => [
            deployment.deploymentId,
            deployment.upstreamModelId,
            compiledWire(deployment).wire,
          ]),
        },
        {
          attemptCeiling: group.totalNativeAttemptCeiling,
          contextWindowTokens: largestWindow(deployments),
          strategy: group.routingStrategy?.routingStrategyId,
          members: deployments.map((deployment) => [
            deployment.deploymentId,
            deployment.upstreamModelId,
            WIRE_OF[memberSlice(group, deployment).providerDialectId],
          ]),
        },
        `${slug} on ${protocol}`,
      );
    }
  }
});

test("a sealed ModelGroup routes to every candidate's deployments on its own wire", () => {
  const original = fixtureValue(
    AUTHORITY.modelGroups?.find(
      (group) =>
        isListed(group) &&
        group.clientDialects.some(
          (dialect) =>
            new Set(
              dialect.candidates.map(
                ({ groupId }) =>
                  AUTHORITY.deploymentGroups
                    .filter((candidate) => candidate.groupId === groupId)
                    .map(
                      (candidate) => candidate.operations[0]!.providerDialectId,
                    )[0],
              ),
            ).size > 1,
        ),
    ),
  );
  const slug = "fixture/mixed-wire";
  const authority = {
    ...AUTHORITY,
    deployments: AUTHORITY.deployments.map((deployment) => ({
      ...deployment,
      limits: { ...deployment.limits, contextWindowTokens: 50000 },
    })),
    modelGroups: [
      ...(AUTHORITY.modelGroups ?? []),
      {
        ...original,
        modelGroupId: "fixture-mixed-wire",
        publicModelId: slug,
        clientDialects: original.clientDialects.map((dialect) => ({
          ...dialect,
          contextWindowTokens: 12345,
        })),
      },
    ],
  };
  let belowMembers = 0;
  let checked = 0;
  for (const modelGroup of authority.modelGroups) {
    if (!isListed(modelGroup)) continue;
    for (const dialect of modelGroup.clientDialects) {
      const protocol = PROTOCOLS.find(
        (id) => DIALECT_OF[id] === dialect.clientDialectId,
      );
      if (
        protocol === undefined ||
        declaredGroup(modelGroup.publicModelId, protocol)
      )
        continue;
      const members = dialect.candidates.flatMap(({ groupId }) => {
        const member = AUTHORITY.deploymentGroups.find(
          (group) => group.groupId === groupId,
        );
        assert.ok(member, groupId);
        return enabledDeployments(member).map((deployment) => ({
          deployment: fixtureValue(
            authority.deployments.find(
              (candidate) => candidate.deploymentId === deployment.deploymentId,
            ),
          ),
          wire: WIRE_OF[memberSlice(member, deployment).providerDialectId],
        }));
      });
      const route = compiledRoute(
        authority,
        modelGroup.publicModelId,
        protocol,
      );
      assert.ok(
        route !== undefined,
        `${modelGroup.publicModelId} on ${protocol}`,
      );
      assert.deepEqual(
        {
          attemptCeiling: route.attemptCeiling,
          contextWindowTokens: route.contextWindowTokens,
          groupId: route.groupId,
          members: route.deployments.map((deployment) => [
            deployment.upstreamModelId,
            compiledWire(deployment).wire,
          ]),
          strategy: route.strategy,
        },
        {
          attemptCeiling: modelGroup.maxRequestNativeAttempts,
          contextWindowTokens:
            members.length === 0 ? undefined : dialect.contextWindowTokens,
          groupId: modelGroup.modelGroupId,
          members: members.map(({ deployment, wire }) => [
            deployment.upstreamModelId,
            wire,
          ]),
          strategy: modelGroup.modelGroupStrategy.modelGroupStrategyId,
        },
        `${modelGroup.publicModelId} on ${protocol}`,
      );
      checked += 1;
      // The reviewed ceiling, not the members' own windows.
      const window = largestWindow(members.map(({ deployment }) => deployment));
      if (
        modelGroup.publicModelId === slug &&
        dialect.contextWindowTokens !== undefined &&
        window !== undefined &&
        dialect.contextWindowTokens < window
      )
        belowMembers += 1;
    }
  }
  assert.ok(checked > 0);
  assert.ok(
    belowMembers > 0,
    "no ModelGroup seals a ceiling below its members' windows",
  );
  assert.ok(
    PROTOCOLS.some((protocol) => {
      const route = compiledRoute(authority, slug, protocol);
      return (
        route !== undefined &&
        new Set(
          route.deployments.map((deployment) => compiledWire(deployment).wire),
        ).size > 1
      );
    }),
  );
  // A ModelGroup that is not listed addresses nothing.
  const unlisted = {
    ...authority,
    modelGroups: authority.modelGroups.map((group) => ({
      ...group,
      discovery: { listed: false },
    })),
  };
  assert.equal(compiledRoute(unlisted, slug, "responses"), undefined);
  assert.equal(
    slugBindings("compiled-authority", [slug], unlisted).get(slug)?.kind,
    "unbound",
  );
});

test("a record run binds a ModelGroup slug to one member's own Groups, and only a member that has them", async () => {
  const slug = "fixture/record-group";
  const member = "fixture-member-model";
  const authority: pureRoutes.CompiledAuthorityDocument = {
    deployments: [
      {
        deploymentId: "fixture-member",
        enabled: true,
        providerId: "openai",
        upstreamModelId: member,
        operations: [
          {
            operationId: "fixture.operation",
            providerDialectId: "openai.responses",
            effectiveBehaviorBindings: [],
          },
        ],
      },
    ],
    deploymentGroups: Object.values(DIALECT_OF).map((dialect) => ({
      groupId: `fixture-member-${dialect}`,
      publicModelId: member,
      enabled: true,
      discovery: { listed: true },
      clientDialectId: dialect,
      deploymentIds: ["fixture-member"],
      operations: [
        {
          operationId: "fixture.operation",
          providerDialectId: "openai.responses",
        },
      ],
    })),
  };
  const sealed = new Map([
    [
      slug,
      {
        slug,
        kind: "sealed" as const,
        requestModel: slug,
      },
    ],
  ]);
  const bound = withMemberBindings(sealed, authority, {
    [slug]: member,
  });
  assert.deepEqual(bound.get(slug), {
    slug,
    kind: "stand-in",
    requestModel: member,
  });
  assert.equal(withMemberBindings(sealed, authority, {}), sealed);
  assert.throws(
    () =>
      withMemberBindings(
        sealed,
        {
          ...authority,
          deploymentGroups: authority.deploymentGroups.slice(0, 2),
        },
        { [slug]: member },
      ),
    /fixture-member-model has no compiled group of its own on openai\.responses/u,
  );
  assert.throws(
    () =>
      withMemberBindings(sealed, undefined, {
        [slug]: member,
      }),
    /need compiled authority/u,
  );
  // The orchestrator hands the map to the run as JSON.
  assert.deepEqual(memberBindingsFrom({}), {});
  assert.deepEqual(
    memberBindingsFrom({
      [MEMBER_BINDINGS_ENV]: JSON.stringify({ [slug]: member }),
    }),
    { [slug]: member },
  );
  for (const malformed of [
    '["fixture-member-model"]',
    '{"fixture/record-group":7}',
    "null",
  ]) {
    assert.throws(
      () => memberBindingsFrom({ [MEMBER_BINDINGS_ENV]: malformed }),
      /must map slugs to member model ids/u,
      malformed,
    );
  }
});
