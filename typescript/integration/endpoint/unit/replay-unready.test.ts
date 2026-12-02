import assert from "node:assert/strict";
import { test } from "vitest";
import { PROVIDER_WIRES } from "@tokedex/llm-replay";
import { COMPILED_NATIVE_WIRES } from "../mock/providers.ts";
import { replayUnready, replayUnreadyLine } from "../targets/compiled-route.ts";

// Invented members on hosts taken from the recorder's own wire registry, so a
// new templated host changes the registry and not this test.
const dialectFor = (wire: string) =>
  Object.entries(COMPILED_NATIVE_WIRES).find(([, value]) => value === wire)![0];
const member = (
  entry: (typeof PROVIDER_WIRES)[number],
  authProfile = { type: "api-key" },
) => ({
  deploymentId: "fixture-member--default",
  providerId: entry.provider,
  operations: [{ providerDialectId: dialectFor(entry.wire), authProfile }],
});
const hasDialect = (entry: (typeof PROVIDER_WIRES)[number]) =>
  Object.values(COMPILED_NATIVE_WIRES).includes(entry.wire);
// A provider with a templated wire may also have a literal one; take hosts whose every wire agrees.
const templated = PROVIDER_WIRES.find(
  (entry) => hasDialect(entry) && entry.upstreamBase.includes("{"),
)!;
const literal = PROVIDER_WIRES.find(
  (entry) =>
    hasDialect(entry) &&
    PROVIDER_WIRES.every(
      (other) =>
        other.provider !== entry.provider || !other.upstreamBase.includes("{"),
    ),
)!;

test("a replay session leaves a member on a templated recorder wire, or one that signs each request, unready", () => {
  assert.ok(
    templated && literal,
    "the registry holds a templated and a literal wire",
  );
  assert.equal(replayUnready(member(templated)), true);
  assert.equal(replayUnready(member(literal)), false);
  assert.equal(replayUnready(member(literal, { type: "aws-sigv4" })), true);
});

test("a replay session leaves a member that exchanges its key for a token unready, and says so", () => {
  const exchanged = {
    ...member(literal, { type: "oauth2-jwt-bearer" }),
    deploymentId: "fixture-exchanged--default",
  };
  assert.equal(replayUnready(exchanged), true);
  assert.equal(
    replayUnreadyLine([member(literal), exchanged]),
    "replay leaves 1 member(s) unready, replaying their Groups through the other members: " +
      "fixture-exchanged--default (exchanges its key for a token)",
  );
});

test("a replay session names each member it leaves unready, and why", () => {
  // Two members on the templated host, as Azure's Opus and Sonnet are, beside a signing one.
  const named = (deploymentId: string, base: ReturnType<typeof member>) => ({
    ...base,
    deploymentId,
  });
  const disabled = {
    ...named("fixture-disabled--default", member(templated)),
    enabled: false,
  };
  assert.equal(
    replayUnreadyLine([
      member(literal),
      named("fixture-templated-b--default", member(templated)),
      named("fixture-signing--default", member(literal, { type: "aws-sigv4" })),
      named("fixture-templated-a--default", member(templated)),
      disabled,
    ]),
    "replay leaves 3 member(s) unready, replaying their Groups through the other members: " +
      "fixture-signing--default (signs each request), " +
      "fixture-templated-a--default (no reviewed recorder wire), " +
      "fixture-templated-b--default (no reviewed recorder wire)",
  );
  assert.equal(replayUnreadyLine([member(literal)]), undefined);
});
