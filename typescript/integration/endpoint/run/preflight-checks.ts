import assert from "node:assert/strict";

import { PUBLIC_PROTOCOLS, assertJsonContent, errorCode } from "./probes.ts";
import { clientDialectIdForProtocol } from "../targets/slug-bindings.ts";
import type {
  RouterProbes,
  RouterPreflightState,
  RouterPreflightAssertion,
} from "./types.ts";

export function assertCompiledCompactionDiscovery(
  probes: RouterProbes,
  state: RouterPreflightState,
  available?: ReadonlySet<string>,
) {
  // Availability addresses are request model + NUL + client dialect, not matrix slugs.
  const rows = probes.models.payload?.models ?? [];
  for (const [address, sealed] of probes.sealedWindows ?? []) {
    if (available !== undefined && !available.has(address)) continue;
    const [model, dialect] = address.split("\0");
    const row = rows.find(
      (entry) => entry.slug === model && entry.client_dialect_id === dialect,
    );
    if (row === undefined) {
      if (state.credentialHostAddresses?.has(address) === false) continue;
      assert.ok(
        available === undefined && (!state.localTarget || sealed === undefined),
        `${model} on ${dialect} has no Codex discovery row for its sealed window`,
      );
      continue;
    }
    if (sealed === undefined) {
      assert.equal(
        row.context_window,
        undefined,
        `${model} on ${dialect} advertises a window compiled authority does not seal`,
      );
      assert.equal(row.auto_compact_token_limit, undefined);
      continue;
    }
    assert.equal(
      row.context_window,
      sealed,
      `${model} on ${dialect} advertises window ${row.context_window}, sealed ${sealed}`,
    );
    assert.equal(row.max_context_window, sealed);
    assert.equal(
      row.auto_compact_token_limit,
      Math.floor((sealed * 55) / 100),
      `${model} on ${dialect} advertises compaction limit ${row.auto_compact_token_limit}`,
    );
  }
}

/**
 * Every router preflight assertion, in run order. PREFLIGHT_CHECK_NAMES is
 * derived from this table so the Vitest suite cannot drift from the checks
 * that actually run. An entry may write to `state`: `model discovery` fills
 * state.contextWindows, which the run later reads to size compaction cells.
 */
const PREFLIGHT_CHECKS: readonly RouterPreflightAssertion[] = Object.freeze([
  {
    name: "target configuration",
    assert: (probes: RouterProbes, state: RouterPreflightState) => {
      assert.equal(probes.target.kind, "router");
      assert.equal(probes.target.protocol, "router");
    },
  },
  {
    name: "health",
    assert: (probes: RouterProbes, state: RouterPreflightState) => {
      assert.equal(probes.health.status, 200);
      assertJsonContent(probes.health, "health");
      assert.equal(probes.health.payload?.ok, true);
      const managed =
        probes.target.gatewayVariant === "worker" ||
        probes.target.gatewayVariant === "worker-compiled";
      assert.equal(
        probes.health.payload?.service,
        managed ? "aa-router" : "tokedex",
      );
    },
  },
  {
    name: "readiness and release identity",
    assert: (probes: RouterProbes, state: RouterPreflightState) => {
      assert.equal(probes.ready.status, 200);
      assertJsonContent(probes.ready, "readyz");
      assertJsonContent(probes.version, "version");
      assert.equal(probes.ready.payload?.ok, true);
      if (probes.target.expectedReleaseEnvironment) {
        assert.equal(
          probes.ready.payload?.release?.environment,
          probes.target.expectedReleaseEnvironment,
        );
      } else {
        assert.match(
          probes.ready.payload?.release?.environment ?? "",
          /^[a-z][a-z0-9-]{0,31}$/u,
        );
      }
      assert.match(
        probes.ready.payload?.release?.commit_sha ?? "",
        /^[0-9a-f]{40}$/u,
      );
      assert.deepEqual(
        probes.version.payload?.release,
        probes.ready.payload?.release,
      );
    },
  },
  {
    name: "compiled model discovery",
    applies: (probes: RouterProbes) => probes.discovery !== "managed",
    assert: (probes: RouterProbes, state: RouterPreflightState) => {
      assert.equal(probes.models.status, 200);
      assertJsonContent(probes.models, "models");
      const reviewed = new Set(
        probes.compiledDiscoveryRows.map((row) => JSON.stringify(row)),
      );
      const listed = new Set<string>();
      for (const entry of probes.models.payload?.data ?? []) {
        assert.equal(entry.object, "model");
        const row = JSON.stringify({
          clientDialectId: entry.client_dialect_id,
          model: entry.id,
        });
        assert.ok(reviewed.has(row), `unreviewed compiled discovery ${row}`);
        listed.add(`${entry.id}\0${entry.client_dialect_id}`);
      }
      // A local target holds every credential its authority names, so a
      // bound model it does not list is a serving gap, not an absent key.
      if (!state.localTarget) return;
      for (const binding of probes.bindings?.values() ?? []) {
        if (binding.kind === "unbound") continue;
        // A model is owed only the dialects its reviewed rows name.
        const owed = probes.compiledDiscoveryRows
          .filter((row) => row.model === binding.requestModel)
          .map((row) => row.clientDialectId);
        const dialects =
          owed.length > 0
            ? owed
            : PUBLIC_PROTOCOLS.map(({ id }) => clientDialectIdForProtocol(id));
        for (const dialect of dialects) {
          const address = `${binding.requestModel}\0${dialect}`;
          if (state.credentialHostAddresses?.has(address) === false) continue;
          assert.ok(
            listed.has(`${binding.requestModel}\0${dialect}`),
            `${binding.requestModel}, bound for ${binding.slug}, is not discoverable on ${dialect}`,
          );
        }
      }
    },
  },
  {
    name: "compiled compaction discovery",
    applies: (probes: RouterProbes) => probes.sealedWindows !== undefined,
    assert: (probes, state) => assertCompiledCompactionDiscovery(probes, state),
  },
  {
    name: "missing authentication envelope",
    assert: (probes: RouterProbes, state: RouterPreflightState) => {
      const expected = probes.target.capabilities.unauthenticated;
      assert.equal(probes.missingAuth.status, expected.status);
      assertJsonContent(probes.missingAuth, "missing authentication");
      assert.equal(errorCode(probes.missingAuth), expected.code);
    },
  },
  {
    name: "malformed authentication envelope",
    assert: (probes: RouterProbes, state: RouterPreflightState) => {
      // A local worker refuses a well-formed unknown developer bearer as a
      // permission denial; the hosted worker and the Node gateways reject it
      // as an invalid key.
      const expected = state.localTarget
        ? probes.target.capabilities.malformedBearer.local
        : probes.target.capabilities.malformedBearer.hosted;
      assert.equal(probes.malformedAuth.status, expected.status);
      assertJsonContent(probes.malformedAuth, "malformed authentication");
      assert.equal(errorCode(probes.malformedAuth), expected.code);
    },
  },
  ...PUBLIC_PROTOCOLS.map(({ id }) => ({
    name: `${id} edge-to-Worker admission`,
    assert: (probes: RouterProbes) => {
      const response = probes.protocolProbes[id];
      assert.equal(
        response.status,
        400,
        `${id} returned HTTP ${response.status}: ${response.responseText.slice(0, 500)}`,
      );
      assertJsonContent(response, `${id} invalid request`);
      if (id === "messages") {
        const payload = response.payload as Record<string, unknown>;
        const error = payload.error as Record<string, unknown>;
        assert.equal(payload.type, "error");
        assert.equal(error.type, "invalid_request_error");
      } else {
        const payload = response.payload as Record<string, unknown>;
        const error = payload.error as Record<string, unknown>;
        assert.equal(error.type, "invalid_request_error");
        assert.equal(typeof error.code, "string");
      }
    },
  })),
]);

const PREFLIGHT_CHECK_NAMES = Object.freeze(
  PREFLIGHT_CHECKS.map(({ name }) => name),
);

export { PREFLIGHT_CHECKS, PREFLIGHT_CHECK_NAMES };
