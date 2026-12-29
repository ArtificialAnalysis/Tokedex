import { replayNow } from "./replay-clock.ts";
import assert from "node:assert/strict";
import { serve } from "@hono/node-server";
import { createInMemoryContinuationLeaseStore } from "@tokedex/core/ir";

import type { ContinuationLossCell } from "../matrix/continuation-loss-cells.ts";
import { continuationSeedBody } from "../scenarios/continuation-loss.ts";
import { seedContinuationToolTurn } from "../scenarios/continuation-loss-seed.ts";
import {
  compiledRoute,
  clientDialectIdForProtocol,
  type CompiledAuthorityDocument,
} from "./slug-bindings.ts";
import { continuationSeedDeployment } from "./compiled-route.ts";
import { revisedContinuationAuthority } from "./continuation-loss-authority.ts";
import {
  startContinuationLossControl,
  continuationPhase,
  type ContinuationPhase,
} from "./continuation-loss-control.ts";
import {
  createCompiledGatewayApp,
  createCompiledGatewayDepsFromStore,
} from "./compiled-gateway.ts";
import { closeServer } from "./http.ts";
import { startDirectGroupControl } from "./direct-group-control.ts";
import { DIRECT_GROUP_RETENTION_MS } from "../matrix/direct-group-cells.ts";
import type { createInstalledCompiledGatewayAuthority } from "./compiled-gateway.ts";
import type { ContinuationLookupObservation } from "./continuation-loss-control.ts";
import type { ContinuationLeaseLookup } from "@tokedex/core/ir";

type Installed = ReturnType<typeof createInstalledCompiledGatewayAuthority>;
type Options = Parameters<typeof createCompiledGatewayDepsFromStore>[0];

export async function startContinuationLossGateway({
  installed,
  options,
  ownerKey,
  port,
  directGroups = false,
}: {
  installed: Installed;
  options: Options;
  ownerKey: string;
  port: number;
  directGroups?: boolean;
}) {
  let clock = replayNow();
  const now = () => clock;
  let lastLookup: ContinuationLookupObservation | undefined;
  function freshStore() {
    const store = createInMemoryContinuationLeaseStore({ now });
    return {
      ...store,
      resolve: async (lookup: ContinuationLeaseLookup) => {
        const leases = await store.resolve(lookup);
        lastLookup = {
          ownerKey: lookup.ownerKey,
          publicModelGroup: lookup.publicModelGroup,
          hits: leases.length,
        };
        return leases;
      },
    };
  }
  let store = freshStore();
  let authority = installed.authority;
  let deps = compose();
  let gateway = createCompiledGatewayApp(deps);
  let instance = 1;
  let serial = 0;
  let server: ReturnType<typeof serve>;
  let boundPort = port;
  async function listen() {
    return new Promise<string>((resolve) => {
      server = serve(
        { fetch: gateway.app.fetch, hostname: "127.0.0.1", port: boundPort },
        (info) => {
          boundPort = info.port;
          resolve(`http://127.0.0.1:${info.port}`);
        },
      );
    });
  }
  function compose() {
    return createCompiledGatewayDepsFromStore({
      ...options,
      authority,
      continuationStore: store,
      ...(directGroups ? {} : { continuationTtlMs: 60_000 }),
      now,
    });
  }
  async function seed(cell: ContinuationLossCell, seedModel: string) {
    const input = authority.input as CompiledAuthorityDocument;
    const plan = authority.composition.admittedPlan;
    const route = compiledRoute(
      plan === undefined
        ? input
        : ({
            ...input,
            modelGroups: [...plan.modelGroups],
          } as CompiledAuthorityDocument),
      seedModel,
      cell.protocol,
    );
    assert.ok(route, `missing real seed Group ${seedModel}/${cell.protocol}`);
    const deployment = continuationSeedDeployment(route);
    assert.ok(deployment);
    const binding = deps.bindings.find(
      (entry) =>
        entry.clientDialectId === clientDialectIdForProtocol(cell.protocol),
    );
    assert.ok(binding);
    return seedContinuationToolTurn({
      compiled: deps.compiled,
      ownerKey,
      clientDialectId: clientDialectIdForProtocol(cell.protocol),
      model: seedModel,
      deploymentId: deployment.deploymentId,
      callId: `plain-client-call-${++serial}`,
      request: binding.codec.decode(
        continuationSeedBody(cell.protocol, seedModel),
      ),
    });
  }
  function phase(
    seeded: Awaited<ReturnType<typeof seed>>,
    seedModel: string,
    mechanism: ContinuationPhase["mechanism"],
    before: number,
    hits: number,
  ): ContinuationPhase {
    return continuationPhase(
      {
        callId: seeded.callId,
        seedCalls: seeded.calls,
        seedDeployment: seeded.leases[0]!.target.originDeploymentId,
        revision: seeded.revision,
        ownerKey: seeded.leases[0]!.ownerKey,
        publicModelGroup: seeded.leases[0]!.publicModelGroup,
      },
      {
        seedModel,
        currentRevision: String(
          (authority.input as { revision: string }).revision,
        ),
        instanceBefore: before,
        instanceAfter: instance,
        mechanism,
        originalLeaseHits: hits,
      },
    );
  }
  const baseUrl = await listen();
  const control = directGroups
    ? await startDirectGroupControl({
        reset: async () => {
          clock += DIRECT_GROUP_RETENTION_MS + 120_000;
          store = freshStore();
          deps = compose();
          gateway.runtime.replace(deps);
          lastLookup = undefined;
        },
        advance: async (milliseconds) => {
          clock += milliseconds;
          lastLookup = undefined;
        },
        inspect: async () => {
          assert.ok(
            lastLookup,
            "real HTTP did not resolve a continuation lease",
          );
          return lastLookup;
        },
      })
    : await startContinuationLossControl({
        inspect: async () => {
          assert.ok(
            lastLookup,
            "real HTTP did not resolve a continuation lease",
          );
          return lastLookup;
        },
        prepare: async (cell) => {
          clock += 120_000;
          authority = installed.authority;
          store = freshStore();
          deps = compose();
          gateway.runtime.replace(deps);
          const seeded = await seed(cell, cell.slug);
          const lease = seeded.leases[0]!;
          const hits = await store.resolve({
            ownerKey,
            publicModelGroup: lease.publicModelGroup,
            keys: lease.keys,
          });
          assert.equal(hits.length, 1);
          lastLookup = undefined;
          return phase(seeded, cell.slug, "seed", instance, hits.length);
        },
        transition: async (cell) => {
          // The present-pin HTTP control may consume its tool call. A second real
          // Engine seed gives the loss phase a fresh, observed open lease.
          const seedModel =
            cell.loss === "model-switch"
              ? cell.slug === "openai/gpt-6-luna"
                ? "anthropic/claude-haiku-5.5"
                : "openai/gpt-6-luna"
              : cell.slug;
          const seeded = await seed(cell, seedModel);
          const lease = seeded.leases[0]!;
          assert.equal(
            (
              await store.resolve({
                ownerKey,
                publicModelGroup: lease.publicModelGroup,
                keys: lease.keys,
              })
            ).length,
            1,
          );
          const before = instance;
          let mechanism: ContinuationPhase["mechanism"];
          if (cell.loss === "delayed") {
            clock =
              Math.max(...seeded.leases.map((entry) => entry.expiresAt)) + 1;
            mechanism = "expired";
          } else if (cell.loss === "restart") {
            await closeServer(server);
            await gateway.runtime.close();
            store = freshStore();
            deps = compose();
            gateway = createCompiledGatewayApp(deps);
            instance += 1;
            assert.equal(await listen(), baseUrl);
            mechanism = "embedded-restarted";
          } else if (cell.loss === "config-change") {
            authority = await revisedContinuationAuthority(
              installed,
              options.state,
              `fixture-revision-${serial}`,
            );
            deps = compose();
            gateway.runtime.replace(deps);
            mechanism = "revision-replaced";
          } else {
            mechanism = "model-namespace-changed";
            assert.notEqual(seedModel, cell.slug);
          }
          const hits = await store.resolve({
            ownerKey,
            publicModelGroup: lease.publicModelGroup,
            keys: lease.keys,
          });
          assert.equal(
            hits.length,
            cell.loss === "config-change" || cell.loss === "model-switch"
              ? 1
              : 0,
          );
          lastLookup = undefined;
          return phase(seeded, seedModel, mechanism, before, hits.length);
        },
      });
  return {
    baseUrl,
    continuationControlUrl: control.url,
    stop: async () => {
      await control.stop();
      await closeServer(server);
      await gateway.runtime.close();
    },
  };
}
