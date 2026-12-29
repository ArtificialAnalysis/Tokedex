import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import assert from "node:assert/strict";
import { test, type TestContext } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { compilePriceCard } from "@tokedex/provider-configuration/pricing";
import { readCatalogue } from "../config/catalogue.ts";
import { TEST_CATALOGUE_PATH } from "../config/paths.ts";
import {
  bindCapture,
  boundCaptureSpend,
  captureForwardGate,
  captureReservation,
  type CaptureSelection,
} from "../mock/capture-native.ts";
import {
  captureBudgetCheck,
  type CaptureBudget,
} from "../mock/capture-accounting.ts";
import { createSpendGuard, guardEndpoint } from "../mock/spend-guard.ts";
import { validateSentParameters } from "../mock/capture-parameters.ts";
import { COMPILED_NATIVE_WIRES } from "../mock/providers.ts";
import { runCapture, validateCaptureAnswer } from "../mock/run-capture.ts";
import type { CaptureApproval } from "../mock/capture-approval.ts";
import { loadRecordingCover } from "../mock/propose-recording-cover.ts";
import { ONE_SHOT_MARKER } from "../config/markers.ts";
import { createEngine } from "@tokedex/engine";
import { createInMemoryContinuationLeaseStore } from "@tokedex/core/ir";
import {
  buildDirectAdapterRegistry,
  buildProjectionRegistry,
  buildRoutingStrategyRegistry,
  buildModelGroupStrategyRegistry,
  buildBehaviorRegistry,
} from "../../../packages/provider-runtime-assets/src/trusted-registries.ts";
import {
  decodeRequest,
  decodeChatSdkRequest,
} from "@tokedex/codecs/openai-chat";
import { startMockProxy } from "../mock/server.ts";
import { LOCAL_PLACEHOLDER, PROVIDER_WIRES } from "../mock/providers.ts";

const budget = (provider = "openai"): CaptureBudget => ({
  stopUsd: 1,
  providerStopsUsd: {
    openai: 0.9,
    anthropic: 0.9,
    google: 0.9,
    [provider]: 0.9,
  },
  attestation: {
    reference: "synthetic-review",
    coverage: "Synthetic state only, not a global account assertion",
    currentLedgerReference: "/synthetic-current-ledger",
    ledgerUsdByProvider: { openai: 0, anthropic: 0, google: 0, [provider]: 0 },
    outsideLedger: [],
  },
});

function synthetic(dialect: string) {
  const compiled = structuredClone(readCatalogue(TEST_CATALOGUE_PATH).compiled);
  const source = compiled.deploymentGroups.find(
    (entry) =>
      entry.clientDialectId === dialect &&
      singleWireOperation(entry).providerDialectId === dialect,
  )!;
  const group = {
    ...structuredClone(source),
    groupId: "z-explicit",
    publicModelId: "synthetic/explicit",
    deploymentIds: ["synthetic-member"],
    routing: {
      ...source.routing,
      fallbackRules: [],
      maxTotalNativeAttempts: 1,
    },
    totalNativeAttemptCeiling: 1,
  };
  const member = {
    ...structuredClone(
      compiled.deployments.find(
        (entry) => entry.deploymentId === source.deploymentIds[0],
      )!,
    ),
    deploymentId: "synthetic-member",
    upstreamModelId: "synthetic-model",
  };
  compiled.deployments = [member];
  compiled.deploymentGroups = [
    {
      ...structuredClone(group),
      groupId: "a-other",
      publicModelId: "synthetic/other",
    },
    group,
  ];
  const selection: CaptureSelection = {
    groupId: group.groupId,
    deploymentId: member.deploymentId,
    witness: {
      provider: member.providerId,
      model: member.upstreamModelId,
      dialect,
    },
    atom: [
      singleWireOperation(group).operationId,
      singleWireOperation(group).nativeOperationId,
      "basic-response",
      {},
    ],
    budget: budget(member.providerId),
  };
  return { compiled, selection };
}

for (const [dialect, wire] of Object.entries(COMPILED_NATIVE_WIRES)) {
  test(`explicit native capture binds ${wire}, never the lexicographic Group`, async () => {
    const { compiled, selection } = synthetic(dialect);
    const bound = bindCapture(compiled, selection);
    assert.equal(bound.group.groupId, "z-explicit");
    assert.equal(bound.group.publicModelId, "synthetic/explicit");
    assert.equal(bound.wire, wire);
    if (wire === "generate-content")
      assert.match(bound.path, /synthetic%2Fexplicit:generateContent$/);
    else assert.equal(bound.body.model, "synthetic/explicit");
    const call = {
      provider: selection.witness.provider,
      wire,
      model: selection.witness.model,
      body: bound.body,
      bodyBytes: Buffer.byteLength(JSON.stringify(bound.body)),
    };
    const prices = new Map([
      [guardEndpoint(call), compilePriceCard({ input: "2", output: "10" })],
    ]);
    const reservation = captureReservation(selection, call, prices);
    assert.equal(reservation.bodyBytes, call.bodyBytes);
    assert.ok(
      Math.abs(
        reservation.holdUsd -
          ((call.bodyBytes * 2) / 1e6 +
            (2048 * (wire === "generate-content" ? 2 : 1) * 10) / 1e6),
      ) < 1e-12,
    );
    assert.deepEqual(
      validateSentParameters(wire, call.body, {}),
      wire === "generate-content"
        ? { generationConfig: { maxOutputTokens: 2048 } }
        : {},
    );
    const root = await mkdtemp(join(tmpdir(), "native-capture-"));
    try {
      const spend = createSpendGuard({
        ledgerPath: join(root, "ledger.json"),
        stopUsd: 1,
        prices,
      });
      const ticket = await boundCaptureSpend(call, spend).reserve(call);
      assert.ok(!("refused" in ticket));
      assert.equal(spend.ledger().heldUsd, reservation.holdUsd);
      assert.throws(
        () => captureReservation(selection, call, new Map()),
        /no guard price/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("multi-member capture correlates natural engine selection with the actual request before reserve", async () => {
  const { compiled, selection } = synthetic("openai.chat-completions");
  const original = readCatalogue(TEST_CATALOGUE_PATH);
  compiled.modelGroups = [];
  const sourceGroup = original.compiled.deploymentGroups.find(
    (group) =>
      group.clientDialectId === selection.witness.dialect &&
      singleWireOperation(group).providerDialectId ===
        selection.witness.dialect,
  )!;
  const sourceMember = original.compiled.deployments.find(
    (member) => member.deploymentId === sourceGroup.deploymentIds[0],
  )!;
  const first = compiled.deployments[0];
  first.upstreamModelId = sourceMember.upstreamModelId;
  selection.witness.model = first.upstreamModelId;
  const second = { ...structuredClone(first), deploymentId: "second-member" };
  compiled.deployments.push(second);
  const group = compiled.deploymentGroups.find(
    (group) => group.groupId === selection.groupId,
  )!;
  group.deploymentIds.push(second.deploymentId);
  const registries = original.registries;
  const otherMember = original.compiled.deployments.find(
    (member) =>
      member.enabled &&
      member.providerId !== first.providerId &&
      member.operations.some(
        (op) =>
          op.nativeOperationId ===
            singleWireOperation(group).nativeOperationId &&
          op.providerDialectId === group.clientDialectId,
      ),
  )!;
  const admit = () => undefined;
  for (const changedIdentity of [false, true]) {
    Object.assign(
      second,
      changedIdentity ? structuredClone(otherMember) : structuredClone(first),
      { deploymentId: "second-member" },
    );
    for (const selected of [first, second]) {
      const wanted = {
        ...selection,
        deploymentId: selected.deploymentId,
        witness: {
          ...selection.witness,
          provider: selected.providerId,
          model: selected.upstreamModelId,
        },
      };
      const native = bindCapture(compiled, wanted);
      const gate = captureForwardGate(wanted, native.wire, undefined, true);
      let reserves = 0;
      const descriptor = PROVIDER_WIRES.find(
        (entry) =>
          entry.provider === first.providerId && entry.wire === native.wire,
      )!;
      const proxy = await startMockProxy({
        mode: "record",
        recordingPath: "/synthetic-must-not-write/recordings.jsonl",
        credentials: { [descriptor.credential]: LOCAL_PLACEHOLDER },
        beforeForward: gate.check,
        spend: {
          async reserve() {
            reserves++;
            return { refused: "synthetic-planning-only" };
          },
        },
      });
      try {
        const engine = createEngine({
          mode: "compiled",
          compiled: {
            input: compiled,
            composition: {
              adapters: buildDirectAdapterRegistry(
                registries.adapter,
                admit,
                compiled.deployments,
              ),
              projections: buildProjectionRegistry(
                registries.projectionContract,
                admit,
              ),
              routingStrategies: buildRoutingStrategyRegistry(
                registries.routingStrategy,
                admit,
              ),
              modelGroupStrategies: buildModelGroupStrategyRegistry(
                registries.modelGroupStrategy!,
                admit,
              ),
              behaviors: buildBehaviorRegistry(
                registries.behaviorContract,
                admit,
                registries.adapter,
              ),
              // Synthetic authority only; production capture uses installed validation unchanged.
              validator: { validate: () => compiled },
            },
            ports: {
              authentication: {
                isReady: () => true,
                resolve: () => async (request) => ({
                  ...request.headers,
                  authorization: `Bearer ${LOCAL_PLACEHOLDER}`,
                }),
              },
              continuationStore: createInMemoryContinuationLeaseStore(),
              observer: gate.observe,
              fetchImpl: async (input, init) => {
                const url = new URL(
                  typeof input === "string"
                    ? input
                    : input instanceof URL
                      ? input.href
                      : input.url,
                );
                return fetch(
                  `${proxy.origin}/_upstream/${url.host}${url.pathname}`,
                  init,
                );
              },
            },
          },
        });
        let failure = "";
        await assert.rejects(
          engine.respond(
            {
              tenantId: compiled.tenantId,
              publicModelId: group.publicModelId,
              clientDialectId: group.clientDialectId,
            },
            decodeChatSdkRequest(decodeRequest(native.body).request),
            {
              ownerKey: "synthetic-owner",
            },
          ),
          (error: unknown) => {
            failure = String(error);
            return true;
          },
        );
        if (selected === first) {
          assert.equal(
            reserves,
            1,
            `${failure}; ${proxy.takeRecordRefusals().join(",")}`,
          );
          assert.equal(gate.result().requestModel, first.upstreamModelId);
        } else {
          assert.equal(reserves, 0);
          assert.throws(gate.result, /exactly one/);
          assert.ok(
            proxy
              .takeRecordRefusals()
              .some((reason) =>
                reason.includes("capture-route-selection-drift"),
              ),
          );
        }
      } finally {
        await proxy.close();
      }
    }
  }
});

test("capture refuses disabled, private, cross-native, mismatched, fallback and multi-attempt authority", () => {
  const changes = [
    (
      group: ReturnType<
        typeof synthetic
      >["compiled"]["deploymentGroups"][number],
    ) => {
      group.enabled = false;
    },
    (
      group: ReturnType<
        typeof synthetic
      >["compiled"]["deploymentGroups"][number],
    ) => {
      group.addressable = false;
    },
    (
      group: ReturnType<
        typeof synthetic
      >["compiled"]["deploymentGroups"][number],
    ) => {
      group.discovery.listed = false;
    },
    (
      group: ReturnType<
        typeof synthetic
      >["compiled"]["deploymentGroups"][number],
    ) => {
      singleWireOperation(group).providerDialectId = "google.generate-content";
    },
    (
      group: ReturnType<
        typeof synthetic
      >["compiled"]["deploymentGroups"][number],
    ) => {
      group.deploymentIds = ["wrong-member"];
    },
    (
      group: ReturnType<
        typeof synthetic
      >["compiled"]["deploymentGroups"][number],
    ) => {
      group.routing.fallbackRules = [
        { failureClassId: "timeout", fallbackGroupIds: ["a-other"] },
      ] as typeof group.routing.fallbackRules;
    },
    (
      group: ReturnType<
        typeof synthetic
      >["compiled"]["deploymentGroups"][number],
    ) => {
      group.routing.maxTotalNativeAttempts = 2;
    },
    (
      group: ReturnType<
        typeof synthetic
      >["compiled"]["deploymentGroups"][number],
    ) => {
      group.totalNativeAttemptCeiling = 2;
    },
  ];
  for (const change of changes) {
    const { compiled, selection } = synthetic("openai.responses");
    change(compiled.deploymentGroups[1]);
    assert.throws(
      () => bindCapture(compiled, selection),
      /exact enabled public native/,
    );
  }
  const { compiled, selection } = synthetic("openai.responses");
  selection.groupId = "unknown";
  assert.throws(
    () => bindCapture(compiled, selection),
    /exact enabled public native/,
  );
  selection.groupId = "z-explicit";
  selection.atom[1] = "wrong-operation";
  assert.throws(
    () => bindCapture(compiled, selection),
    /exact enabled public native/,
  );
});

test("a capture in a Group of several hosts is pinned to its own member, with no retry", () => {
  const { compiled, selection } = synthetic("anthropic.messages");
  const group = compiled.deploymentGroups.find(
    (entry) => entry.groupId === selection.groupId,
  )!;
  const other = {
    ...structuredClone(compiled.deployments[0]!),
    deploymentId: "other-host-member",
    providerId: "other-host",
  };
  compiled.deployments.push(other);
  group.deploymentIds.push(other.deploymentId);
  // One attempt per member, as a two-host Group compiles.
  group.routing.maxTotalNativeAttempts = 2;
  group.totalNativeAttemptCeiling = 2;
  assert.deepEqual(bindCapture(compiled, selection).memberProof, {
    groupId: selection.groupId,
    deploymentId: selection.deploymentId,
    dialect: "anthropic.messages",
  });
  // A retry beyond one attempt per member, or any fallback, still refuses.
  group.routing.maxTotalNativeAttempts = 3;
  assert.throws(
    () => bindCapture(compiled, selection),
    /exact enabled public native/,
  );
  group.routing.maxTotalNativeAttempts = 2;
  group.routing.fallbackRules = [
    { failureClassId: "timeout", fallbackGroupIds: ["a-other"] },
  ] as typeof group.routing.fallbackRules;
  assert.throws(
    () => bindCapture(compiled, selection),
    /exact enabled public native/,
  );
});

test("single-use forward and reservation gates deny drift and second attempts before side effects", async () => {
  const { selection } = synthetic("openai.responses");
  const exchange = {
    provider: "openai",
    wire: "responses",
    requestModel: selection.witness.model,
    host: "api.openai.com",
    path: "/v1/responses",
    body: { max_output_tokens: 2048 },
  };
  const gate = captureForwardGate(selection, "responses", exchange);
  assert.equal(gate.check(exchange), undefined);
  assert.deepEqual(gate.result(), exchange);
  assert.deepEqual(gate.check(exchange), { refuse: "capture-second-forward" });
  assert.throws(() => gate.result(), /exactly one/);
  for (const changed of [
    { ...exchange, requestModel: "wrong" },
    { ...exchange, host: "wrong" },
    { ...exchange, body: {} },
  ]) {
    assert.ok(
      captureForwardGate(selection, "responses", exchange).check(changed),
    );
  }
  assert.ok(
    captureForwardGate(selection, "responses").check({
      ...exchange,
      body: { reasoning: { effort: "high" } },
    }),
  );
  const call = {
    provider: "openai",
    wire: "responses",
    model: selection.witness.model,
    body: exchange.body,
    bodyBytes: 32,
  };
  let reserves = 0;
  const spend = boundCaptureSpend(call, {
    async reserve() {
      reserves++;
      return { async settle() {} };
    },
  });
  assert.ok(!("refused" in (await spend.reserve(call))));
  assert.deepEqual(await spend.reserve(call), {
    refused: "capture-second-reservation",
  });
  assert.equal(reserves, 1);
  const drift = boundCaptureSpend(call, {
    async reserve() {
      throw new Error("must not reserve");
    },
  });
  assert.deepEqual(await drift.reserve({ ...call, bodyBytes: 31 }), {
    refused: "capture-reservation-drift",
  });
});

test("accounting includes pending and outside-ledger liabilities once, checks real ledger and provider limits", () => {
  const input = budget();
  input.attestation.ledgerUsdByProvider.openai = 0.05155;
  input.attestation.outsideLedger = [
    {
      provider: "openai",
      usd: 0.0042,
      basis: "spent",
      attribution: "synthetic outside-ledger probe",
      sourceReference: "synthetic-prior-probe",
    },
    {
      provider: "google",
      usd: 0.175104,
      basis: "pending",
      attribution: "synthetic separate pending operation",
      sourceReference: "synthetic-pending-operation",
    },
  ];
  const preview = captureBudgetCheck(input, "openai", 0.02);
  assert.ok(Math.abs(preview.providerUsd.openai - 0.07575) < 1e-12);
  assert.equal(preview.providerUsd.google, 0.175104);
  const ledger = {
    schema: "aa-router.live-spend-ledger/v1" as const,
    stopUsd: 1,
    tripped: false,
    calls: [
      {
        id: 1,
        at: "synthetic",
        provider: "openai",
        model: null,
        status: null,
        usd: 0.05155,
        basis: "orphaned" as const,
      },
    ],
  };
  assert.deepEqual(captureBudgetCheck(input, "openai", 0.02, ledger), preview);
  assert.throws(
    () => captureBudgetCheck(input, "openai", 0.02, { ...ledger, calls: [] }),
    /below attested/,
  );
  input.providerStopsUsd.openai = 0.07;
  assert.throws(
    () => captureBudgetCheck(input, "openai", 0.02),
    /provider sublimit/,
  );
  input.providerStopsUsd.openai = 10;
  assert.throws(() => captureBudgetCheck(input, "openai", 1), /aggregate stop/);
});

// The full inventory validates every plan against the shipped catalogue.
test(
  "public maintained dry-run encodes every floor binding on every native wire without credential, external fetch, or ledger access",
  { timeout: 180_000 },
  checkMaintainedDryRun,
);

async function checkMaintainedDryRun(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "capture-cli-"));
  const originalEnv = process.env;
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const logs: string[] = [];
  // The shipped recording cover takes seconds to derive and every plan below
  // checks the same one: derive it once, inside the first capture, so its
  // derivation still runs under the forbidden-environment guard.
  let cover: ReturnType<typeof loadRecordingCover> | undefined;
  const loadCover = () => (cover ??= loadRecordingCover());
  try {
    // No ambient values, including any credentials, are copied or inspected.
    process.env = new Proxy({} as NodeJS.ProcessEnv, {
      get(_target, key) {
        if (
          typeof key === "string" &&
          /API_KEY|SPEND_LEDGER|SPEND_STOP/u.test(key)
        )
          throw new Error(`forbidden environment read ${key}`);
        return undefined;
      },
    });
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      assert.equal(
        url.hostname,
        "127.0.0.1",
        "dry-run attempted external provider connection",
      );
      return originalFetch(input, init);
    };
    console.log = (value: unknown) => {
      logs.push(String(value));
    };
    const data = JSON.parse(
      await readFile(
        new URL("../mock/recording-cover-data.json", import.meta.url),
        "utf8",
      ),
    );
    const compiled = readCatalogue().compiled;
    const bindingsRaw = await readFile(
      new URL("../mock/capture-floor-bindings.json", import.meta.url),
      "utf8",
    );
    const bindings = JSON.parse(bindingsRaw) as {
      groupId: string;
      deploymentId: string;
    }[];
    const calls: CaptureApproval["calls"] = [];
    let totalHold = 0;
    for (const binding of bindings) {
      const group = compiled.deploymentGroups.find(
        (group) => group.groupId === binding.groupId,
      )!;
      const member = compiled.deployments.find(
        (member) => member.deploymentId === binding.deploymentId,
      )!;
      const dialect = group.clientDialectId;
      const entry = data.assignments.find(
        (entry: { witness: CaptureSelection["witness"]; atoms: unknown[][] }) =>
          entry.witness.dialect === dialect &&
          entry.witness.model === member.upstreamModelId &&
          entry.witness.provider === member.providerId &&
          entry.atoms.some((atom) => atom[2] === "basic-response"),
      );
      assert.ok(entry, `missing maintained basic assignment for ${dialect}`);
      const selection: CaptureSelection = {
        groupId: group.groupId,
        deploymentId: group.deploymentIds[0],
        witness: entry.witness,
        atom: entry.atoms.find(
          (atom: unknown[]) => atom[2] === "basic-response",
        ),
        budget: budget(entry.witness.provider),
      };
      const file = join(root, "selection.json");
      await writeFile(file, JSON.stringify(selection));
      await runCapture(["--capture-cover", file, "--dry-run"], { loadCover });
      const plan = JSON.parse(logs.at(-1)!);
      assert.equal(plan.groupId, group.groupId);
      assert.equal(plan.nativeWire, COMPILED_NATIVE_WIRES[dialect]);
      assert.equal(plan.plannedProviderForwards, 1);
      assert.equal(plan.actualProviderForwards, 0);
      assert.ok(plan.reservation.holdUsd >= 0);
      calls.push({
        groupId: plan.groupId,
        deploymentId: plan.deploymentId,
        provider: selection.witness.provider,
        wire: plan.nativeWire,
        model: selection.witness.model,
        planSha256: plan.planSha256,
      });
      totalHold += plan.reservation.holdUsd;
      await t.annotate(
        JSON.stringify({
          groupId: group.groupId,
          holdUsd: plan.reservation.holdUsd,
          bodyBytes: plan.reservation.bodyBytes,
          bodySha256: plan.reservation.sha256,
          planSha256: plan.planSha256,
          sourceDigest: plan.sourceDigest,
        }),
      );
      assert.equal(
        plan.reservation.bodyBytes,
        Buffer.byteLength(JSON.stringify(plan.reservation.body)),
      );
    }
    assert.ok(totalHold < 1);
    await t.annotate(`exact input-inclusive floor reservations: ${totalHold}`);
    const lastPlan = JSON.parse(logs.at(-1)!);
    const sha = (raw: string) => createHash("sha256").update(raw).digest("hex");
    const raw = JSON.stringify({
      schema: "aa-router.capture-approval/v1",
      reference: "synthetic-only-dry-run-control",
      operator: "not-an-operator-approval",
      sourceDigest: lastPlan.sourceDigest,
      bindingsSha256: sha(bindingsRaw),
      notBefore: "2020-01-01T00:00:00Z",
      expiresAt: "2100-01-01T00:00:00Z",
      ledgerPath: budget().attestation.currentLedgerReference,
      runStopUsd: 1,
      calls,
    } satisfies CaptureApproval);
    const approvalFile = join(root, "synthetic-approval.json");
    await writeFile(approvalFile, raw);
    await runCapture(
      [
        "--capture-cover",
        join(root, "selection.json"),
        "--dry-run",
        "--expected-plan-sha256",
        lastPlan.planSha256,
        "--approval-file",
        approvalFile,
        "--approval-sha256",
        sha(raw),
      ],
      { loadCover },
    );
    assert.equal(JSON.parse(logs.at(-1)!).planSha256, lastPlan.planSha256);
    await t.annotate(
      "valid maintained floor approval accepted by the dry-run runner; zero external forwards, credentials or ledger access",
    );
    const mismatched = JSON.parse(raw) as CaptureApproval;
    const selected = mismatched.calls.find(
      (call) =>
        call.groupId === lastPlan.groupId &&
        call.deploymentId === lastPlan.deploymentId,
    )!;
    selected.planSha256 =
      selected.planSha256 === "f".repeat(64) ? "e".repeat(64) : "f".repeat(64);
    const mismatchedRaw = JSON.stringify(mismatched);
    await writeFile(approvalFile, mismatchedRaw);
    await assert.rejects(
      runCapture(
        [
          "--capture-cover",
          join(root, "selection.json"),
          "--dry-run",
          "--expected-plan-sha256",
          lastPlan.planSha256,
          "--approval-file",
          approvalFile,
          "--approval-sha256",
          sha(mismatchedRaw),
        ],
        { loadCover },
      ),
      /not in the reviewed approval/,
      "post-plan validation must bind the selected approval plan even when the expected CLI plan matches",
    );
  } finally {
    process.env = originalEnv;
    globalThis.fetch = originalFetch;
    console.log = originalLog;
    await rm(root, { recursive: true, force: true });
  }
}

test("public CLI rejects missing selection and unsafe flags before credentials", () => {
  for (const [args, refusal] of [
    [["--capture-cover"], /--capture-cover requires a JSON file/],
    [
      ["--capture-cover", "/missing", "--target", "gateway"],
      /requires --expected-plan-sha256/,
    ],
    [["--dry-run", "--unknown"], /^usage: /],
  ] as [string[], RegExp][]) {
    const run = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        new URL("../mock/run-mockgen.ts", import.meta.url).pathname,
        ...args,
      ],
      { env: {}, encoding: "utf8" },
    );
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, refusal);
    assert.doesNotMatch(run.stderr, /not set|requires OPENAI_API_KEY/);
  }
});

test("fresh ledger accounts sourced external held, actual and pending liabilities without fabricating entries", () => {
  const input = budget();
  input.attestation.outsideLedger = [
    {
      provider: "openai",
      usd: 0.0512,
      basis: "held",
      attribution: "synthetic prior hold",
      sourceReference: "external-source",
    },
    {
      provider: "openai",
      usd: 0.00035,
      basis: "spent",
      attribution: "synthetic prior usage",
      sourceReference: "external-source",
    },
    {
      provider: "openai",
      usd: 0.0042,
      basis: "spent",
      attribution: "synthetic separate probe",
      sourceReference: "external-probe",
    },
    {
      provider: "google",
      usd: 0.175104,
      basis: "pending",
      attribution: "synthetic independent pending reservation",
      sourceReference: "external-pending",
    },
  ];
  const fresh = {
    schema: "aa-router.live-spend-ledger/v1" as const,
    stopUsd: 1,
    tripped: false,
    calls: [],
  };
  const check = captureBudgetCheck(input, "openai", 0, fresh);
  assert.equal(check.runUsd, 0);
  assert.ok(Math.abs(check.externalLiabilityUsd - 0.230854) < 1e-12);
  input.providerStopsUsd = { openai: 10, google: 10, anthropic: 10 };
  assert.equal(captureBudgetCheck(input, "openai", 0.99, fresh).runUsd, 0.99);
  assert.deepEqual(fresh.calls, []);
  input.attestation.outsideLedger[0].sourceReference =
    input.attestation.currentLedgerReference;
  assert.throws(
    () => captureBudgetCheck(input, "openai", 0, fresh),
    /outside-ledger/,
  );
});

test("capture requires the maintained effective cap, not merely a stated cap", () => {
  for (const [dialect, wire] of Object.entries(COMPILED_NATIVE_WIRES)) {
    const { compiled, selection } = synthetic(dialect);
    const body = bindCapture(compiled, selection).body;
    const changed = structuredClone(body);
    if (wire === "generate-content")
      (changed.generationConfig as Record<string, unknown>).maxOutputTokens = 1;
    else
      changed[
        wire === "messages"
          ? "max_tokens"
          : wire === "responses"
            ? "max_output_tokens"
            : "max_completion_tokens"
      ] = 1;
    const call = {
      provider: selection.witness.provider,
      wire,
      model: selection.witness.model,
      body: changed,
      bodyBytes: Buffer.byteLength(JSON.stringify(changed)),
    };
    const prices = new Map([
      [guardEndpoint(call), compilePriceCard({ input: "2", output: "10" })],
    ]);
    assert.throws(
      () => captureReservation(selection, call, prices),
      /explicit output cap/,
    );
  }
});

test("native answers require the visible semantic marker and complete finish state on every wire", () => {
  const answers = [
    [
      "messages",
      {
        content: [{ type: "text", text: ONE_SHOT_MARKER }],
        stop_reason: "end_turn",
      },
      { stop_reason: "max_tokens" },
    ],
    [
      "responses",
      {
        output: [
          {
            type: "message",
            content: [{ type: "output_text", text: ONE_SHOT_MARKER }],
          },
        ],
        status: "completed",
      },
      { status: "incomplete" },
    ],
    [
      "chat-completions",
      {
        choices: [
          { message: { content: ONE_SHOT_MARKER }, finish_reason: "stop" },
        ],
      },
      {
        choices: [
          { message: { content: ONE_SHOT_MARKER }, finish_reason: "length" },
        ],
      },
    ],
    [
      "generate-content",
      {
        candidates: [
          {
            content: { parts: [{ text: ONE_SHOT_MARKER }] },
            finishReason: "STOP",
          },
        ],
      },
      {
        candidates: [
          {
            content: { parts: [{ text: ONE_SHOT_MARKER }] },
            finishReason: "MAX_TOKENS",
          },
        ],
      },
    ],
  ] as const;
  for (const [wire, answer, incomplete] of answers) {
    validateCaptureAnswer(wire, answer);
    assert.throws(
      () => validateCaptureAnswer(wire, { ...answer, ...incomplete }),
      /marker missing or response incomplete/,
    );
    assert.throws(
      () =>
        validateCaptureAnswer(
          wire,
          JSON.parse(
            JSON.stringify(answer).replaceAll(ONE_SHOT_MARKER, "absent"),
          ),
        ),
      /marker missing/,
    );
    assert.throws(() => validateCaptureAnswer(wire, {}), /marker missing/);
  }
  assert.throws(
    () =>
      validateCaptureAnswer("generate-content", {
        candidates: [
          {
            content: { parts: [{ text: ONE_SHOT_MARKER, thought: true }] },
            finishReason: "STOP",
          },
        ],
      }),
    /marker missing/,
  );
});

test("prior excess is enforced only for the selected provider, never another provider", () => {
  const input = budget();
  input.providerStopsUsd = { openai: 10, google: 10, anthropic: 10 };
  input.attestation.outsideLedger.push({
    provider: "openai",
    usd: 10.01,
    attribution: "synthetic prior",
    sourceReference: "different-ledger",
    basis: "held",
  });
  assert.equal(captureBudgetCheck(input, "google", 0.01).runUsd, 0.01);
  assert.throws(
    () => captureBudgetCheck(input, "openai", 0.01),
    /provider sublimit for openai/,
  );
});

test("independent capture processes cannot lose concurrent ledger reservations", async () => {
  const root = await mkdtemp(join(tmpdir(), "capture-lock-"));
  const ledger = join(root, "ledger.json");
  const lockModule = new URL("../mock/capture-ledger-lock.ts", import.meta.url)
    .href;
  const spendModule = new URL("../mock/spend-guard.ts", import.meta.url).href;
  const code = `
    import { withCaptureLedgerLock } from ${JSON.stringify(lockModule)};
    import { createSpendGuard } from ${JSON.stringify(spendModule)};
    import { compilePriceCard } from '@tokedex/provider-configuration/pricing';
    await withCaptureLedgerLock(${JSON.stringify(ledger)}, async () => {
      const spend = createSpendGuard({ ledgerPath: ${JSON.stringify(ledger)}, stopUsd: 1,
        prices: new Map([['openai-responses--synthetic', compilePriceCard({ input: '2', output: '10' })]]) });
      const ticket = await spend.reserve({ provider: 'openai', wire: 'responses', model: 'synthetic', body: {max_output_tokens: 2048}, bodyBytes: 32 });
      if ('refused' in ticket) throw new Error(ticket.refused);
      process.stdout.write('held\\n');
      await new Promise(resolve => process.stdin.once('data', resolve));
      await ticket.settle(500, undefined);
    });`;
  const first = spawn(process.execPath, ["--input-type=module", "-e", code], {
    env: {},
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    await once(first.stdout, "data");
    const second = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", code],
      { env: {}, encoding: "utf8", timeout: 10_000 },
    );
    assert.notEqual(second.status, 0);
    assert.match(second.stderr, /exclusively owned/);
    first.stdin.end("settle");
    const [status] = await once(first, "exit");
    assert.equal(status, 0);
    const result = JSON.parse(await readFile(ledger, "utf8"));
    assert.equal(result.calls.length, 1);
    assert.equal(result.calls[0].basis, "hold");
    assert.ok(result.calls[0].usd > 0);
  } finally {
    first.stdin.end("settle");
    await rm(root, { recursive: true, force: true });
  }
});
