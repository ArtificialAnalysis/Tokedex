import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import { createHash } from "node:crypto";

import { replayUnready } from "./compiled-route.ts";

// Reviewed coordinates, not transformations. Installed compiled authority owns
// every projection and decides whether the actual client request is admitted.
const ROUTES = Object.freeze(
  [
    [
      "codex-native",
      "codex",
      "openai-gpt-5-6-luna-responses",
      "openai/gpt-5.6-luna",
      "openai.responses",
      "openai.responses",
    ],
    [
      "claude-native",
      "claude",
      "anthropic-claude-sonnet-5-messages",
      "anthropic/claude-sonnet-5",
      "anthropic.messages",
      "anthropic.messages",
    ],
    [
      "codex-anthropic",
      "codex",
      "openai-responses-claude-sonnet-5",
      "anthropic/claude-sonnet-5",
      "openai.responses",
      "anthropic.messages",
    ],
    [
      "codex-google",
      "codex",
      "openai-responses-gemini-3-5-flash-lite",
      "google/gemini-3.5-flash-lite",
      "openai.responses",
      "google.generate-content",
    ],
    [
      "claude-openai",
      "claude",
      "anthropic-gpt-5-6-luna-messages",
      "openai/gpt-5.6-luna",
      "anthropic.messages",
      "openai.responses",
    ],
    [
      "claude-google",
      "claude",
      "anthropic-gemini-3-5-flash-lite-messages",
      "google/gemini-3.5-flash-lite",
      "anthropic.messages",
      "google.generate-content",
    ],
  ].map(
    ([
      id,
      client,
      groupId,
      publicModelId,
      clientDialectId,
      providerDialectId,
    ]) =>
      Object.freeze({
        id,
        client,
        groupId,
        publicModelId,
        clientDialectId,
        providerDialectId,
        nativeOperationId: `${providerDialectId}.create`,
        path:
          clientDialectId === "openai.responses"
            ? "/v1/responses"
            : "/v1/messages",
      }),
  ),
);

export type CompiledClientRoute = {
  id: string;
  client: string;
  groupId: string;
  publicModelId: string;
  clientDialectId: string;
  providerDialectId: string;
  nativeOperationId: string;
  path: string;
};
export type DeploymentGroup = {
  groupId: string;
  enabled: boolean;
  discovery?: { listed?: boolean };
  clientDialectId: string;
  publicModelId: string;
  operations: {
    providerDialectId: string;
    nativeOperationId: string;
    operationId: string;
  }[];
  deploymentIds: string[];
};
export type Deployment = {
  deploymentId: string;
  providerId: string;
  enabled: boolean;
  upstreamModelId: string;
  operations: {
    operationId: string;
    providerDialectId: string;
    nativeOperationId: string;
  }[];
};
export type CompiledAuthority = {
  deploymentGroups: DeploymentGroup[];
  deployments: Deployment[];
  contentDigest: string;
  revision: string;
};

function compiledClientRoute(id: string): CompiledClientRoute {
  const route = ROUTES.find((candidate) => candidate.id === id) as
    CompiledClientRoute | undefined;
  if (route === undefined) throw new Error("unreviewed compiled client route");
  return route;
}

function bindCompiledClientRoute({
  id,
  client,
  compiled,
  sourceCommit,
}: {
  id: string;
  client: string;
  compiled: CompiledAuthority;
  sourceCommit: string;
}) {
  const route = compiledClientRoute(id);
  const group = compiled.deploymentGroups.find(
    (candidate) => candidate.groupId === route.groupId,
  );
  // The route's one deployment: a Group may also span hosts the replay double
  // has no recordings for (a Vertex member exchanges its key for a token), and
  // replays through its one recorded member.
  const recorded = (group?.deploymentIds ?? []).filter((deploymentId) => {
    const member = compiled.deployments.find(
      (candidate) => candidate.deploymentId === deploymentId,
    );
    return member !== undefined && !replayUnready(member);
  });
  if (
    !/^[0-9a-f]{40}$/u.test(sourceCommit ?? "") ||
    route.client !== client ||
    group?.enabled !== true ||
    group.discovery?.listed !== true ||
    group.clientDialectId !== route.clientDialectId ||
    group.publicModelId !== route.publicModelId ||
    singleWireOperation(group).providerDialectId !== route.providerDialectId ||
    singleWireOperation(group).nativeOperationId !== route.nativeOperationId ||
    recorded.length !== 1
  ) {
    throw new Error(
      "compiled client route differs from installed Group authority",
    );
  }
  const deployment = compiled.deployments.find(
    (candidate) => candidate.deploymentId === recorded[0],
  );
  const operation = deployment?.operations.find(
    (candidate) =>
      candidate.operationId === singleWireOperation(group).operationId,
  );
  if (
    deployment?.enabled !== true ||
    operation?.providerDialectId !== route.providerDialectId ||
    operation.nativeOperationId !== route.nativeOperationId ||
    typeof compiled.contentDigest !== "string" ||
    typeof compiled.revision !== "string"
  ) {
    throw new Error(
      "compiled client route differs from installed deployment authority",
    );
  }
  return Object.freeze({
    ...route,
    sourceCommit,
    deploymentId: deployment.deploymentId,
    upstreamModelId: deployment.upstreamModelId,
    operationId: operation.operationId,
    compiledConfigurationDigest: compiled.contentDigest,
    compiledConfigurationRevision: compiled.revision,
    groupSnapshotSha256: createHash("sha256")
      .update(JSON.stringify(group))
      .digest("hex"),
  });
}

export {
  ROUTES as COMPILED_CLIENT_ROUTES,
  compiledClientRoute,
  bindCompiledClientRoute,
};
