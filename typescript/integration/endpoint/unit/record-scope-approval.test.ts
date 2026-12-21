import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import assert from "node:assert/strict";
import { test } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCatalogue } from "../config/catalogue.ts";
import {
  RECORD_SELECTION_ENV,
  recordSelectionFrom,
  selectRecordCells,
} from "../config/record-selection.ts";
import { harnessEnvironment } from "../mock/run-shared.ts";
import {
  recordScopePreview,
  resolveRecordSelection,
} from "../mock/record-selection.ts";
import {
  recordScopeEnvelope,
  recordScopeGate,
  recordPlanDigest,
  validateRecordScopeApproval,
  type RecordScopeApproval,
} from "../mock/record-scope-approval.ts";
import {
  createSpendGuard,
  SPEND_LEDGER_ENV,
  SPEND_STOP_ENV,
  type Ledger,
} from "../mock/spend-guard.ts";
import {
  claimRecordScopeApproval,
  recordScopeSpend,
  runApprovedRecordScope,
  withApprovedRecordScope,
} from "../mock/run-record-scope.ts";
import { guardEndpoint } from "../mock/spend-guard.ts";
import { compiledWire } from "../mock/providers.ts";
import {
  assertRecordScopeDryRun,
  boundedExtraHold,
  boundedTurnUsd,
  recordScopeWorstCase,
  unboundedBilling,
} from "../mock/record-scope-approval.ts";
import { reassembleStream } from "@tokedex/llm-replay";
import {
  compilePriceCard,
  type PriceCard,
} from "@tokedex/provider-configuration/pricing";
import { classifyExchange } from "../mock/classify.ts";
import { TOOL_MARKER } from "../config/markers.ts";
import type { Scope } from "../mock/types.ts";
import { nativeReservation } from "../mock/capture-native.ts";
import { REPLAY_QUESTION } from "../config/markers.ts";
import { createServer } from "node:http";
import { listenLoopback, closeServer } from "../targets/http.ts";
import { startCompiledGatewayTarget } from "../targets/gateway-compiled.ts";
import { startMockProxy } from "../mock/server.ts";
import { LOCAL_PLACEHOLDER } from "../mock/providers.ts";
import { continuationBody } from "../scenarios/bodies.ts";
import { TEST_CATALOGUE_PATH } from "../config/paths.ts";
import { cellKey, type MatrixCell } from "../matrix/cells.ts";
import { cellRequestBudget } from "../config/request-budgets.ts";
import type { CompiledAuthorityDocument } from "../targets/slug-bindings.ts";

const compiledAuthority = readCatalogue().compiled;
const group = compiledAuthority.deploymentGroups.find(
  (group) =>
    group.enabled &&
    group.discovery.listed &&
    group.clientDialectId === "openai.responses" &&
    singleWireOperation(group).providerDialectId === group.clientDialectId &&
    group.deploymentIds.length === 1 &&
    group.routing.fallbackRules.length === 0 &&
    group.totalNativeAttemptCeiling === 1 &&
    // The second cell below is a native continuation, which only a Group that
    // binds provider-state continuation can serve, and a member that needs a
    // tenant slot has no origin offline at all. Stated rather than left to
    // first match: a Group that admits less now sorts ahead of this one.
    group.capabilities.includes("continuation.provider-state") &&
    group.deploymentIds.every(
      (id) =>
        Object.keys(
          compiledAuthority.deployments.find(
            (deployment) => deployment.deploymentId === id,
          )?.slotResolverRefs ?? {},
        ).length === 0,
    ),
)!;
const slugs = [group.publicModelId];
const ids = ["non-agent-one-shot", "non-agent-native-continuation"].map(
  (scenario) => `${scenario}::curl::responses::${slugs[0]}::strict`,
);
const setup = (async () => {
  const scope = await resolveRecordSelection(
    "cells",
    {
      targetKind: "gateway-compiled",
      environment: {},
      record: true,
      cellIds: ids,
    },
    slugs,
  );
  const plan = await recordScopePreview(scope);
  // Said once, here, in the terms of the refusal: the pick above has to land on
  // a Group whose capture binding plans offline. A member behind a tenant slot
  // has no origin, and a Group that binds no provider-state continuation cannot
  // carry the second cell, and either way every case below fails obscurely on
  // an unresolved first native request.
  assert.equal(
    plan.cells[0].unresolved,
    null,
    `${group.groupId}: ${plan.cells[0].unresolved}`,
  );
  return { scope, plan };
})();
const now = () => Date.parse("2020-01-01T12:00:00Z");
const sha = (raw: string) => createHash("sha256").update(raw).digest("hex");

test("approved recording spends one cumulative call envelope and refuses an extra retry", async () => {
  const { scope, plan } = await setup;
  const root = await mkdtemp(join(tmpdir(), "scope-call-bound-"));
  try {
    const environment = {
      [SPEND_LEDGER_ENV]: join(root, "ledger.json"),
      [SPEND_STOP_ENV]: "5",
    };
    const spend = recordScopeSpend(scope, environment);
    const body = plan.cells[0].knownNativeRequests[0].reservation.body;
    const deployment = scope.authority!.deployments.find(
      (entry) => entry.deploymentId === group.deploymentIds[0],
    )!;
    const call = {
      provider: deployment.providerId,
      wire: "responses",
      model: deployment.upstreamModelId,
      body,
      bodyBytes: Buffer.byteLength(JSON.stringify(body)),
    };
    assert.equal(spend.ledger().maxForwardCalls, scope.clientRequestCeiling);
    for (let index = 0; index < scope.clientRequestCeiling; index++) {
      const ticket = await spend.reserve(call);
      assert.ok(!("refused" in ticket));
      await ticket.settle(200, {
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    }
    const refused = await spend.reserve(call);
    assert.ok("refused" in refused);
    assert.match(refused.refused, /forward-call bound/);
    // Reopening the same ledger does not replenish the count or spend envelope.
    assert.ok(
      "refused" in (await recordScopeSpend(scope, environment).reserve(call)),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("scoped HTTP target preserves request context through natural selection, recorder reservation and loopback continuation", async () => {
  const { scope, plan } = await setup;
  const root = await mkdtemp(join(tmpdir(), "scope-loopback-"));
  let upstreamCalls = 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      upstreamCalls++;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: `resp_synthetic_${upstreamCalls}`,
          object: "response",
          status: "completed",
          model: body.model,
          output: [
            {
              id: "msg_synthetic",
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "synthetic violet-731" }],
            },
          ],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  const origin = await listenLoopback(server);
  const spend = createSpendGuard({
    ledgerPath: join(root, "ledger.json"),
    stopUsd: 0.75,
  });
  const approval = {
    expiresAt: "2020-01-02T00:00:00Z",
    envelope: recordScopeEnvelope(scope),
    providerStopsUsd: { openai: 0.5 },
    providerPriorUsd: { openai: 0 },
  } as unknown as RecordScopeApproval;
  const gate = recordScopeGate(scope, approval, spend, plan, undefined, now);
  const proxy = await startMockProxy({
    mode: "record",
    recordingPath: join(root, "recordings.jsonl"),
    upstreamBases: { openai: origin },
    credentials: { OPENAI_API_KEY: LOCAL_PLACEHOLDER },
    beforeForward: gate.beforeForward,
    spend: gate.spend,
  });
  const target = await startCompiledGatewayTarget({
    environment: {},
    providerProxyOrigin: proxy.origin,
    captureObserver: gate.captureObserver,
    captureRequest: gate.captureRequest,
  });
  try {
    const send = (body: unknown, id = ids[1]) =>
      fetch(`${target.baseUrl}/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${target.bearer}`,
          "content-type": "application/json",
          "x-tokedex-record-cell": id,
        },
        body: JSON.stringify(body),
      });
    const first = await send(continuationBody(scope.cells[1]));
    const answer = await first.json();
    assert.equal(first.status, 200, JSON.stringify(answer));
    const secondBody = {
      model: slugs[0],
      input: REPLAY_QUESTION,
      previous_response_id: answer.id,
      max_output_tokens: 2048,
      store: true,
    };
    const second = await send(secondBody);
    assert.equal(second.status, 200, await second.text());
    assert.equal(upstreamCalls, 2);
    const third = await send(secondBody);
    assert.ok(third.status >= 400);
    await third.arrayBuffer();
    assert.equal(upstreamCalls, 2);
    await proxy.drain();
    assert.equal(spend.ledger().calls.length, 2);
  } finally {
    await target.stop();
    await proxy.drain();
    await proxy.close();
    await closeServer(server);
    await rm(root, { recursive: true, force: true });
  }
});

test("explicit record selection survives the child contract without aliases or ambient override", async () => {
  const selectedSlugs = ["synthetic-child-group"];
  const selectedIds = [
    "non-agent-one-shot",
    "non-agent-native-continuation",
  ].map(
    (scenario) => `${scenario}::curl::responses::${selectedSlugs[0]}::strict`,
  );
  const previous = process.env;
  process.env = {};
  try {
    const target = {
      baseUrl: "http://127.0.0.1:1",
      bearer: "synthetic-placeholder",
      kind: "gateway-compiled",
    };
    const selection = { slugs: selectedSlugs, cellIds: selectedIds };
    const environment = harnessEnvironment(target, "synthetic", {
      recordSelection: selection,
    });
    assert.deepEqual(recordSelectionFrom(environment), selection);
    const cells = selectRecordCells(
      selectedIds.map((id) => ({ id })),
      selection,
    );
    assert.deepEqual(
      cells.map((cell) => cell.id),
      selectedIds,
    );
    assert.equal(
      recordSelectionFrom(harnessEnvironment(target, "synthetic")),
      undefined,
    );
    assert.throws(
      () =>
        recordSelectionFrom({
          [RECORD_SELECTION_ENV]: JSON.stringify({
            slugs: selectedSlugs,
            cellIds: [selectedIds[0], selectedIds[0]],
          }),
        }),
      /invalid/,
    );
    assert.throws(
      () =>
        selectRecordCells(cells, {
          slugs: selectedSlugs,
          cellIds: ["unpinned-cell"],
        }),
      /unknown explicit/,
    );
  } finally {
    process.env = previous;
  }
});

test("scope approval pins cells, bindings, source, plan, independent budget and persistent no-retry claim", async () => {
  const { scope, plan } = await setup;
  const approval: RecordScopeApproval = {
    schema: "aa-router.record-scope-approval/v1",
    operator: "synthetic-only",
    reference: "not-an-operator-approval",
    sourceDigest: plan.sourceDigest,
    planSha256: recordPlanDigest(plan),
    notBefore: "2020-01-01T00:00:00Z",
    expiresAt: "2020-01-02T00:00:00Z",
    ledgerPath: "/synthetic-only-ledger",
    stopUsd: 0.75,
    providerStopsUsd: { openai: 0.5 },
    providerPriorUsd: { openai: 0 },
    slugs,
    envelope: recordScopeEnvelope(scope),
  };
  const context = {
    scope,
    plan,
    sourceDigest: plan.sourceDigest,
    slugs,
    ledgerPath: approval.ledgerPath,
  };
  const raw = JSON.stringify(approval);
  validateRecordScopeApproval(raw, sha(raw), context, now());
  for (const mutate of [
    (input: RecordScopeApproval) => {
      input.envelope.pop();
    },
    (input: RecordScopeApproval) => {
      input.envelope[0].deployments![0].deploymentId = "substitute";
    },
    (input: RecordScopeApproval) => {
      input.planSha256 = "f".repeat(64);
    },
    (input: RecordScopeApproval) => {
      input.sourceDigest = "f".repeat(64);
    },
    (input: RecordScopeApproval) => {
      input.ledgerPath = "/another-ledger";
    },
    (input: RecordScopeApproval) => {
      input.envelope[0].clientRequests++;
    },
    (input: RecordScopeApproval) => {
      input.providerStopsUsd = {};
    },
    (input: RecordScopeApproval) => {
      input.expiresAt = "2019-01-01";
    },
  ]) {
    const copy = structuredClone(approval);
    mutate(copy);
    const changed = JSON.stringify(copy);
    assert.throws(() =>
      validateRecordScopeApproval(changed, sha(changed), context, now()),
    );
  }
  assert.throws(() =>
    validateRecordScopeApproval(
      raw.replace("record-scope-approval", "capture-approval"),
      sha(raw),
      context,
      now(),
    ),
  );
  const root = await mkdtemp(join(tmpdir(), "scope-claim-"));
  try {
    const path = join(root, "ledger.json");
    await claimRecordScopeApproval(path, sha(raw));
    await assert.rejects(claimRecordScopeApproval(path, sha(raw)), /EEXIST/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("scope native gate binds first bodies, enforces ordered continuation and reserves every accepted forward", async () => {
  const { scope, plan } = await setup;
  const root = await mkdtemp(join(tmpdir(), "scope-forward-"));
  try {
    for (const mode of [
      "valid",
      "unpinned",
      "body-drift",
      "host-drift",
      "turn2-first",
      "extra-turn",
      "continuation-id-drift",
      "continuation-prompt-drift",
      "reservation-failure",
    ]) {
      const spend = createSpendGuard({
        ledgerPath: join(root, `${mode}.json`),
        stopUsd: mode === "reservation-failure" ? 1e-12 : 0.75,
      });
      const approval: RecordScopeApproval = {
        schema: "aa-router.record-scope-approval/v1",
        operator: "synthetic-only",
        reference: "synthetic-only",
        sourceDigest: plan.sourceDigest,
        planSha256: recordPlanDigest(plan),
        ledgerPath: join(root, `${mode}.json`),
        notBefore: "2020-01-01T00:00:00Z",
        expiresAt: "2020-01-02T00:00:00Z",
        stopUsd: 0.75,
        slugs,
        envelope: recordScopeEnvelope(scope),
        providerStopsUsd: { openai: 0.5 },
        providerPriorUsd: { openai: 0 },
      };
      const gate = recordScopeGate(
        scope,
        approval,
        spend,
        plan,
        undefined,
        now,
      );
      let forwarded = 0;
      const first = plan.cells[1].knownNativeRequests[0];
      const request = async (
        second: boolean,
        cellId = ids[1],
        drift = false,
      ) => {
        const body = second
          ? {
              ...first.reservation.body,
              input:
                mode === "continuation-prompt-drift"
                  ? "unreviewed"
                  : REPLAY_QUESTION,
              previous_response_id:
                mode === "continuation-id-drift"
                  ? "unreviewed"
                  : "synthetic-response",
            }
          : structuredClone(first.reservation.body);
        if (drift) body.temperature = 0.123;
        return gate.captureRequest(
          new Request("http://127.0.0.1/v1/responses", {
            method: "POST",
            headers: {
              "x-tokedex-record-cell": cellId,
              "content-type": "application/json",
            },
            body: JSON.stringify({ ...body, model: slugs[0] }),
          }),
          async () => {
            gate.captureObserver({
              stage: "route-select",
              requestId: `synthetic-${forwarded}`,
              attempt: 0,
              routeIndex: 0,
              route: { deploymentId: group.deploymentIds[0] },
            } as Parameters<typeof gate.captureObserver>[0]);
            const exchange = {
              provider: "openai",
              wire: "responses",
              requestModel: first.reservation.body.model as string,
              host:
                mode === "host-drift"
                  ? "unexpected.invalid"
                  : first.providerHost,
              path: first.providerPath,
              body,
            };
            if (gate.beforeForward(exchange))
              return new Response("refused", { status: 403 });
            const ticket = await gate.spend.reserve({
              provider: exchange.provider,
              wire: exchange.wire,
              model: exchange.requestModel,
              body,
              bodyBytes: Buffer.byteLength(JSON.stringify(body)),
            });
            if ("refused" in ticket)
              return new Response(ticket.refused, { status: 403 });
            forwarded++;
            await ticket.settle(200, undefined);
            return Response.json({ id: "synthetic-response" });
          },
        );
      };
      if (
        mode === "continuation-id-drift" ||
        mode === "continuation-prompt-drift"
      ) {
        assert.equal((await request(false)).status, 200);
        assert.equal((await request(true)).status, 403);
        assert.equal(forwarded, 1);
        assert.equal(spend.ledger().calls.length, 1);
      } else if (mode === "valid" || mode === "extra-turn") {
        assert.equal((await request(false)).status, 200);
        assert.equal((await request(true)).status, 200);
        assert.equal(forwarded, 2);
        assert.equal(spend.ledger().calls.length, 2);
        if (mode === "extra-turn") {
          assert.equal((await request(true)).status, 403);
          assert.equal(forwarded, 2);
        }
      } else {
        assert.equal(
          (
            await request(
              mode === "turn2-first",
              mode === "unpinned" ? "not-approved" : ids[1],
              mode === "body-drift",
            )
          ).status,
          403,
        );
        assert.equal(forwarded, 0);
        assert.equal((await request(false)).status, 403);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Phase2 provider ceiling refuses a continuation whose aggregate fits but selected provider ledger plus prior plus hold exceeds its stop", async () => {
  const { scope, plan } = await setup;
  const root = await mkdtemp(join(tmpdir(), "scope-provider-stop-"));
  const first = plan.cells[1].knownNativeRequests[0];
  const provider = plan.cells[1].deployments[0].provider;
  const model = first.reservation.body.model as string;
  const bodies = [
    first.reservation.body,
    {
      ...first.reservation.body,
      input: REPLAY_QUESTION,
      previous_response_id: "synthetic-response",
    },
  ];
  const calls = bodies.map((body) => ({
    provider,
    wire: "responses",
    model,
    body,
    bodyBytes: Buffer.byteLength(JSON.stringify(body)),
  }));
  const holds = calls.map((call) => nativeReservation(call).holdUsd);
  assert.ok(holds.every((hold) => hold > 0));
  const prior = holds[1];
  const stopUsd = 0.75;
  assert.ok(
    holds[0] + holds[1] < stopUsd,
    "aggregate guard must allow both holds",
  );
  try {
    for (const allowed of [false, true]) {
      const spend = createSpendGuard({
        ledgerPath: join(root, `${allowed}.json`),
        stopUsd,
      });
      let reservations = 0;
      let forwards = 0;
      const providerStop = prior + holds[0] + holds[1] * (allowed ? 1.5 : 0.5);
      assert.ok(
        prior + holds[0] < providerStop,
        "first request fits provider ceiling",
      );
      const approval = {
        expiresAt: "2020-01-02T00:00:00Z",
        envelope: recordScopeEnvelope(scope),
        providerStopsUsd: { [provider]: providerStop },
        providerPriorUsd: { [provider]: prior },
      } as RecordScopeApproval;
      const gate = recordScopeGate(
        scope,
        approval,
        {
          ledger: spend.ledger,
          reserve(call) {
            reservations++;
            return spend.reserve(call);
          },
        },
        plan,
        undefined,
        now,
      );
      for (const [index, call] of calls.entries()) {
        const response = await gate.captureRequest(
          new Request("http://127.0.0.1/v1/responses", {
            method: "POST",
            headers: {
              "x-tokedex-record-cell": ids[1],
              "content-type": "application/json",
            },
            body: JSON.stringify({ ...call.body, model: slugs[0] }),
          }),
          async () => {
            gate.captureObserver({
              stage: "route-select",
              requestId: `synthetic-${index}`,
              attempt: 0,
              routeIndex: 0,
              route: { deploymentId: group.deploymentIds[0] },
            } as Parameters<typeof gate.captureObserver>[0]);
            assert.equal(
              gate.beforeForward({
                provider,
                wire: call.wire,
                requestModel: model,
                host: first.providerHost,
                path: first.providerPath,
                body: call.body,
              }),
              undefined,
              "native continuation must reach the budget guard",
            );
            const ticket = await gate.spend.reserve(call);
            if (!allowed && index === 1) {
              assert.deepEqual(
                ticket,
                { refused: "record-scope-budget-stop" },
                "Phase2 selected-provider ceiling must refuse before spend.reserve",
              );
              return new Response("provider stop", { status: 403 });
            }
            assert.ok(
              !("refused" in ticket),
              "provider-budget positive control must reserve",
            );
            forwards++;
            await ticket.settle(200, undefined);
            return Response.json({ id: "synthetic-response" });
          },
        );
        assert.equal(response.status, !allowed && index === 1 ? 403 : 200);
      }
      assert.equal(reservations, allowed ? 2 : 1);
      assert.equal(forwards, allowed ? 2 : 1);
      assert.equal(spend.ledger().calls.length, allowed ? 2 : 1);
      assert.equal(
        spend.ledger().tripped,
        false,
        "aggregate guard did not cause the refusal",
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Phase2 approved runner refuses existing nonempty and tripped ledgers before credentials or forwards, while unused ledgers reach the credential boundary", async () => {
  const { scope, plan } = await setup;
  const root = await mkdtemp(join(tmpdir(), "scope-unused-ledger-"));
  const previousEnv = process.env;
  const previousFetch = globalThis.fetch;
  let credentialReads = 0;
  let externalCalls = 0;
  try {
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== "127.0.0.1") {
        externalCalls++;
        throw new Error("external calls forbidden");
      }
      return previousFetch(input, init);
    };
    for (const mode of [
      "nonempty",
      "orphaned",
      "tripped",
      "nonempty-tripped",
      "fresh",
      "empty",
    ]) {
      const ledgerPath = join(root, `${mode}.json`);
      const ledger: Ledger = {
        schema: "aa-router.live-spend-ledger/v1",
        stopUsd: 0.75,
        tripped: mode.includes("tripped"),
        calls:
          mode === "nonempty" ||
          mode === "orphaned" ||
          mode === "nonempty-tripped"
            ? [
                {
                  id: 1,
                  at: "synthetic",
                  provider: plan.cells[0].deployments[0].provider,
                  model: null,
                  status: null,
                  usd: 0,
                  basis: mode === "orphaned" ? "held" : "usage",
                },
              ]
            : [],
      };
      const ledgerRaw = JSON.stringify(ledger);
      if (mode !== "fresh") await writeFile(ledgerPath, ledgerRaw);
      const providers = [
        ...new Set(
          plan.cells.flatMap((cell) =>
            cell.deployments.map((member) => member.provider),
          ),
        ),
      ];
      const approval: RecordScopeApproval = {
        schema: "aa-router.record-scope-approval/v1",
        operator: "synthetic-only",
        reference: "not-an-operator-approval",
        sourceDigest: plan.sourceDigest,
        planSha256: recordPlanDigest(plan),
        notBefore: "2020-01-01T00:00:00Z",
        expiresAt: "2100-01-01T00:00:00Z",
        ledgerPath,
        stopUsd: ledger.stopUsd,
        providerStopsUsd: Object.fromEntries(
          providers.map((provider) => [provider, 0.5]),
        ),
        providerPriorUsd: Object.fromEntries(
          providers.map((provider) => [provider, 0]),
        ),
        slugs,
        envelope: recordScopeEnvelope(scope),
      };
      const raw = JSON.stringify(approval);
      const file = join(root, "approval.json");
      await writeFile(file, raw);
      process.env = new Proxy(
        {
          [SPEND_LEDGER_ENV]: ledgerPath,
          [SPEND_STOP_ENV]: String(ledger.stopUsd),
        },
        {
          get(target, key) {
            if (typeof key === "string" && /API_KEY/u.test(key)) {
              credentialReads++;
              throw new Error("synthetic credential boundary reached");
            }
            return target[key as keyof typeof target];
          },
        },
      );
      const unused = mode === "fresh" || mode === "empty";
      const readsBefore = credentialReads;
      await assert.rejects(
        runApprovedRecordScope(scope, slugs, file, sha(raw)),
        unused
          ? /synthetic credential boundary reached/
          : /requires its own unused ledger, not transferred spend or replenishment/,
        `Phase2 own-unused-ledger refusal: ${mode}`,
      );
      assert.equal(credentialReads - readsBefore, unused ? 1 : 0, mode);
      assert.equal(
        (await readdir(root)).includes(
          `${mode}.json.record-scope-approval.json`,
        ),
        unused,
        "used ledger must not consume approval",
      );
      assert.equal(
        (await readdir(root)).includes(`${mode}.json.capture-lock`),
        false,
      );
      if (mode !== "fresh")
        assert.equal(
          await readFile(ledgerPath, "utf8"),
          ledgerRaw,
          "refusal must not rewrite ledger",
        );
    }
    assert.equal(externalCalls, 0);
  } finally {
    process.env = previousEnv;
    globalThis.fetch = previousFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// The bounded cases plan against the invented test catalogue, never the
// shipped one: a hand-built cells scope over it, its invented prices, and a
// curl preview no bounded agent plan reaches.
const testCatalogue = readCatalogue(TEST_CATALOGUE_PATH).compiled;
const testAuthority = testCatalogue as CompiledAuthorityDocument;
const singleMemberGroup = (
  native: (
    candidate: (typeof testCatalogue.deploymentGroups)[number],
  ) => boolean,
) =>
  testCatalogue.deploymentGroups.find(
    (candidate) =>
      candidate.enabled &&
      candidate.discovery.listed &&
      candidate.clientDialectId === "openai.responses" &&
      candidate.deploymentIds.length === 1 &&
      candidate.routing.fallbackRules.length === 0 &&
      candidate.totalNativeAttemptCeiling === 1 &&
      native(candidate),
  )!;
const memberOf = (candidate: { deploymentIds: readonly string[] }) =>
  testCatalogue.deployments.find(
    (entry) => entry.deploymentId === candidate.deploymentIds[0],
  )!;
const agentGroup = singleMemberGroup(
  (entry) =>
    singleWireOperation(entry).providerDialectId === entry.clientDialectId,
);
const crossGroup = singleMemberGroup(
  (entry) =>
    singleWireOperation(entry).providerDialectId === "anthropic.messages",
);
const geminiGroup = singleMemberGroup(
  (entry) =>
    singleWireOperation(entry).providerDialectId === "google.generate-content",
);
const agentSlugs = [agentGroup.publicModelId];
const deployment = memberOf(agentGroup);
const geminiMember = memberOf(geminiGroup);
// A record cells scope as the record selection resolves one, every cell served.
function testScope(
  cellIds: readonly string[],
  authority: CompiledAuthorityDocument = testAuthority,
): Scope {
  const cellSlugs = [...new Set(cellIds.map((id) => id.split("::")[3]!))];
  // Built from the ids, as the named index scope builds its cells, so the
  // test does not depend on which cells the maintained matrix samples.
  const cells = cellIds.map((id): MatrixCell => {
    const [scenario, client, protocol, slug, fidelity] = id.split("::");
    const cell = { scenario, client, protocol, slug, fidelity } as Omit<
      MatrixCell,
      "id" | "static_limitation"
    >;
    assert.equal(cellKey(cell), id, "a well-formed cell id");
    return { ...cell, id, static_limitation: undefined };
  });
  return {
    authority,
    bindings: new Map(
      cellSlugs.map((slug) => [
        slug,
        { slug, kind: "sealed" as const, requestModel: slug },
      ]),
    ),
    cellIds: cells.map((cell) => cell.id),
    cells,
    exchangeRange: { plannedMin: 0, max: 0 },
    clientRequestCeiling: cells.reduce(
      (sum, cell) => sum + cellRequestBudget(cell.scenario, {}),
      0,
    ),
    families: new Map(
      cells.map((cell) => [cell.id, new Set(["semantic_pass"])]),
    ),
    pinnedCells: [],
    parityExceptions: [],
    fidelityRules: [],
    gate: false,
    liveExcludedSlugs: [],
    liveExcludedCells: [],
    matrixContract: "ordinary",
    matrixHash: "synthetic-only",
    name: "cells",
    nameFilter: "",
    memberBindings: {},
    requestBudgets: {},
    reportOnly: new Set(),
    slugSource: "compiled-authority",
    targetKind: "gateway-compiled",
  };
}
const agentIds = ["strict", "best_effort"].map(
  (fidelity) =>
    `agent-tool-turn::codex-cli::responses::${agentSlugs[0]}::${fidelity}`,
);
// Room for the tool lists the plan's fixtures echo, which the dry run screens.
const BOUNDS = { maxOutputTokens: 100, maxRequestBytes: 8_000 };
// Invented rates, $3/M input and $7/M output: a request at the bounds holds
// a token per byte, 8,000 input tokens, and 100 output tokens.
const REQUEST_USD = (8_000 * 3 + 100 * 7) / 1e6;
const agentPrices = new Map(
  [agentGroup, crossGroup, geminiGroup].map((entry) => {
    const member = memberOf(entry);
    return [
      guardEndpoint({
        ...compiledWire({
          providerId: member.providerId,
          providerDialectId: singleWireOperation(entry).providerDialectId,
        }),
        model: member.upstreamModelId,
      }),
      compilePriceCard({ input: "3", output: "7" }),
    ];
  }),
);
const noCurlPreview = async (): Promise<never> => {
  throw new Error("a bounded agent plan previews no curl body");
};
const testPlan = (scope: Scope) =>
  recordScopePreview(scope, {
    cataloguePath: TEST_CATALOGUE_PATH,
    prices: agentPrices,
    previewNative: noCurlPreview,
  });
const withApprovedTestScope = (
  scope: Scope,
  file: string,
  raw: string,
  run: Parameters<typeof withApprovedRecordScope>[4],
  environment: NodeJS.ProcessEnv,
) =>
  withApprovedRecordScope(
    scope,
    [...new Set(scope.cells.map((cell) => cell.slug))],
    file,
    sha(raw),
    run,
    environment,
    {
      cataloguePath: TEST_CATALOGUE_PATH,
      prices: agentPrices,
      previewNative: noCurlPreview,
    },
  );
const agentScope = testScope(agentIds);
const providers = (scope: Scope) => [
  ...new Set(
    recordScopeEnvelope(scope).flatMap(
      (cell) => cell.deployments?.map((member) => member.provider) ?? [],
    ),
  ),
];
// Stirrup's recorded tool lists carry only client tools; Codex's carry a
// hosted web_search, so the dry run refuses every bounded Codex cell.
const stirrupScope = testScope([
  `agent-tool-turn::stirrup-agent::responses::${agentSlugs[0]}::strict`,
]);
// Room for Codex's largest recorded tool list, so its hosted tool, not its
// size, is what the dry run refuses.
const CODEX_ROOM = {
  recordBounds: { ...BOUNDS, maxRequestBytes: 32_000 },
  requestBudgets: { "agent-tool-turn": 2 },
};
const boundedApproval = async (
  scope: Scope,
  {
    stopUsd = 5,
    providerStop = 5,
    prior = 0,
    ledgerPath = "/synthetic-only-ledger",
  } = {},
) => {
  const plan = await testPlan(scope);
  const approval: RecordScopeApproval = {
    schema: "aa-router.record-scope-approval/v1",
    operator: "synthetic-only",
    reference: "not-an-operator-approval",
    sourceDigest: plan.sourceDigest,
    planSha256: recordPlanDigest(plan),
    notBefore: "2020-01-01T00:00:00Z",
    expiresAt: "2100-01-01T00:00:00Z",
    ledgerPath,
    stopUsd,
    providerStopsUsd: Object.fromEntries(
      providers(scope).map((provider) => [provider, providerStop]),
    ),
    providerPriorUsd: Object.fromEntries(
      providers(scope).map((provider) => [provider, prior]),
    ),
    slugs: [...new Set(scope.cells.map((cell) => cell.slug))],
    envelope: recordScopeEnvelope(scope),
  };
  return { plan, approval, raw: JSON.stringify(approval) };
};

test("bounded agent approval states each cell's worst case and refuses one past its provider stop with prior, past its total stop, or without bounds or price", async () => {
  const unbounded = agentScope;
  const scope = { ...unbounded, recordBounds: BOUNDS };
  const perCell = recordScopeEnvelope(scope).map(
    (cell) => cell.clientRequests * REQUEST_USD,
  );
  const both = perCell[0]! + perCell[1]!;
  const validate = async (
    options: Parameters<typeof boundedApproval>[1],
    prices: ReadonlyMap<string, unknown> = agentPrices,
    approved: Scope = scope,
    checked: Scope = approved,
  ) => {
    const { raw } = await boundedApproval(approved, options);
    const plan = await testPlan(checked);
    return validateRecordScopeApproval(
      raw,
      sha(raw),
      {
        scope: checked,
        plan,
        sourceDigest: plan.sourceDigest,
        slugs: agentSlugs,
        ledgerPath: "/synthetic-only-ledger",
      },
      now(),
      {
        cataloguePath: TEST_CATALOGUE_PATH,
        prices: new Map(prices as typeof agentPrices),
      },
    );
  };
  const plan = await testPlan(scope);
  assert.ok(
    plan.cells.every(
      (cell) => typeof cell.worstCaseUsd === "number" && cell.worstCaseUsd > 0,
    ),
    "the plan states every bounded cell's worst case",
  );
  assert.ok(
    (await testPlan(unbounded)).cells.every(
      (cell) => !("worstCaseUsd" in cell) && !("worstCaseUnbounded" in cell),
    ),
    "an unbounded plan, and its digest, are unchanged",
  );
  // Fits the provider stop with its prior; a larger prior does not.
  await validate({ stopUsd: 1, providerStop: both + 0.01, prior: 0.005 });
  await assert.rejects(
    validate({ stopUsd: 1, providerStop: both + 0.01, prior: 0.02 }),
    /worst case/,
  );
  // Each cell fits the provider stop alone; both together do not.
  await assert.rejects(
    validate({ stopUsd: 1, providerStop: perCell[0]! + 1e-6 }),
    /worst case/,
  );
  // The provider fits; the total stop does not.
  await validate({ stopUsd: both + 1e-6, providerStop: 1 });
  await assert.rejects(
    validate({ stopUsd: both - 1e-6, providerStop: 1 }),
    /worst case/,
  );
  await assert.rejects(validate({}, new Map()), /no guard price/);
  // Agent cells without declared bounds stay refused.
  await assert.rejects(validate({}, agentPrices, unbounded), /supports only/);
  // The approval binds the bounds it was made for.
  await assert.rejects(
    validate({}, agentPrices, scope, {
      ...scope,
      recordBounds: { ...BOUNDS, maxOutputTokens: BOUNDS.maxOutputTokens + 1 },
    }),
    /envelope/,
  );
});

test("approved runner admits bounded agent cells without a known first body and binds the bounds to their ledger", async () => {
  const unbounded = stirrupScope;
  const scope = { ...unbounded, recordBounds: BOUNDS };
  const root = await mkdtemp(join(tmpdir(), "scope-bounded-runner-"));
  try {
    const run = async (target: Scope, name: string) => {
      const ledgerPath = join(root, `${name}.json`);
      const { raw } = await boundedApproval(target, { ledgerPath });
      const file = join(root, `${name}-approval.json`);
      await writeFile(file, raw);
      return withApprovedTestScope(
        target,
        file,
        raw,
        async ({ spend }) => {
          assert.equal(spend.ledger().maxOutputTokens, BOUNDS.maxOutputTokens);
          assert.equal(spend.ledger().maxRequestBytes, BOUNDS.maxRequestBytes);
          return "reached";
        },
        { [SPEND_LEDGER_ENV]: ledgerPath, [SPEND_STOP_ENV]: "5" },
      );
    };
    assert.equal(await run(scope, "bounded"), "reached");
    assert.ok(
      (await readdir(root)).includes("bounded.json.record-scope-approval.json"),
      "an admitted plan claims its approval",
    );
    await assert.rejects(run(unbounded, "unbounded"), /supports only/);
    // Codex's own recordings advertise web_search, refused before the claim.
    await assert.rejects(
      run({ ...agentScope, ...CODEX_ROOM }, "codex"),
      /dry run refuses .*hosted tool/,
    );
    assert.equal(
      (await readdir(root)).includes("codex.json.record-scope-approval.json"),
      false,
    );
    assert.equal(
      (await readdir(root)).includes(
        "unbounded.json.record-scope-approval.json",
      ),
      false,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

type Limits = { contextWindowTokens?: number; maxOutputTokens?: number };
// The scope with invented catalogue limits on the agent cells' deployment.
const withLimits = (scope: Scope, limits: Limits): Scope => ({
  ...scope,
  authority: {
    ...scope.authority!,
    deployments: scope.authority!.deployments.map((entry) =>
      entry.deploymentId === deployment.deploymentId
        ? { ...entry, limits: { maxNativeAttempts: 1, ...limits } }
        : entry,
    ),
  },
});

// A bounded agent gate over the agent scope, with `prior` attempts already in
// its ledger; each send runs one client request through to reservation.
async function boundedGate(
  budget: number,
  prior: number,
  root: string,
  {
    recordBounds = BOUNDS as Scope["recordBounds"],
    limits = undefined as Limits | undefined,
    prices,
  }: {
    recordBounds?: Scope["recordBounds"];
    limits?: Limits;
    prices: ReadonlyMap<string, PriceCard>;
  },
) {
  const base = agentScope;
  const scope: Scope = {
    ...(limits === undefined ? base : withLimits(base, limits)),
    recordBounds,
    requestBudgets: { "agent-tool-turn": budget },
  };
  const { approval, plan } = await boundedApproval(scope);
  const ledgerPath = join(root, "ledger.json");
  const ledger: Ledger = {
    schema: "aa-router.live-spend-ledger/v1",
    stopUsd: 5,
    tripped: false,
    calls: Array.from({ length: prior }, (_, index) => ({
      id: index + 1,
      at: "synthetic",
      provider: deployment.providerId,
      model: null,
      status: 200,
      usd: 0,
      basis: "usage" as const,
    })),
  };
  await writeFile(ledgerPath, JSON.stringify(ledger));
  const spend = createSpendGuard({
    ledgerPath,
    stopUsd: 5,
    prices: new Map(prices),
    maxOutputTokens: BOUNDS.maxOutputTokens,
    maxRequestBytes: BOUNDS.maxRequestBytes,
    extraHold: boundedExtraHold(scope),
  });
  const gate = recordScopeGate(
    scope,
    approval,
    spend,
    plan,
    new Map(prices),
    now,
    TEST_CATALOGUE_PATH,
  );
  const origin = new URL(deployment.providerApiOrigin);
  const nativePath = `${origin.pathname.replace(/\/$/u, "")}/v1/responses`;
  let forwarded = 0;
  const send = async ({
    extra = {},
    host = origin.host,
    path = nativePath,
    bodyBytes,
    answer,
  }: {
    extra?: Record<string, unknown>;
    host?: string;
    path?: string;
    bodyBytes?: number;
    answer?: unknown;
  } = {}) => {
    const body = {
      model: agentSlugs[0],
      input: `Run ${TOOL_MARKER}`,
      ...extra,
    };
    const response = await gate.captureRequest(
      new Request("http://127.0.0.1/v1/responses", {
        method: "POST",
        headers: {
          "x-tokedex-record-cell": agentIds[0]!,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      async () => {
        gate.captureObserver({
          stage: "route-select",
          requestId: `synthetic-${forwarded}`,
          attempt: 0,
          routeIndex: 0,
          route: { deploymentId: deployment.deploymentId },
        } as Parameters<typeof gate.captureObserver>[0]);
        const native = { ...body, model: deployment.upstreamModelId };
        if (
          gate.beforeForward({
            provider: deployment.providerId,
            wire: "responses",
            requestModel: deployment.upstreamModelId,
            host,
            path,
            body: native,
          })
        )
          return new Response("forward-refused", { status: 403 });
        const ticket = await gate.spend.reserve({
          provider: deployment.providerId,
          wire: "responses",
          model: deployment.upstreamModelId,
          body: native,
          bodyBytes: bodyBytes ?? Buffer.byteLength(JSON.stringify(native)),
        });
        if ("refused" in ticket)
          return new Response(ticket.refused, { status: 403 });
        forwarded++;
        assert.equal(
          JSON.parse(ticket.serializedBody!).max_output_tokens,
          BOUNDS.maxOutputTokens,
        );
        await ticket.settle(200, answer);
        return Response.json({ id: "synthetic-response" });
      },
    );
    return { status: response.status, text: await response.text() };
  };
  return { send, spend, ledger, forwarded: () => forwarded };
}

test("a bounded agent gate refuses a provider's forward past its approved attempts, existing ledger attempts included", async () => {
  const root = await mkdtemp(join(tmpdir(), "scope-provider-forwards-"));
  try {
    // Two requests per cell over two cells: the provider allows four forwards.
    const { send, spend, ledger, forwarded } = await boundedGate(2, 3, root, {
      prices: agentPrices,
    });
    assert.equal(
      classifyExchange("responses", { input: `Run ${TOOL_MARKER}` }),
      "agent-tool",
    );
    assert.equal((await send()).status, 200);
    // The cell's second request is within its budget, but the provider's
    // fourth forward would pass its approved attempts.
    assert.deepEqual(await send(), {
      status: 403,
      text: "record-scope-budget-stop",
    });
    assert.equal(forwarded(), 1);
    assert.equal(
      spend.ledger().calls.length,
      ledger.calls.length + forwarded(),
    );
    // The gate stays stopped; its refusals never reach the guard's ledger.
    assert.equal((await send()).status, 403);
    assert.equal(
      spend.ledger().calls.length,
      ledger.calls.length + forwarded(),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a bounded agent gate refuses the wrong host, the wrong native path, received bytes over the bound, and billing the bounds cannot hold", async () => {
  const origin = new URL(deployment.providerApiOrigin);
  const base = origin.pathname.replace(/\/$/u, "");
  for (const [label, options, text] of [
    ["control", {}, undefined],
    ["host", { host: "unexpected.invalid" }, "forward-refused"],
    ["path", { path: `${base}/v1/chat/completions` }, "forward-refused"],
    ["prefix", { path: `/elsewhere${base}/v1/responses` }, "forward-refused"],
    // The re-serialized body is far under the bound; the received bytes are not.
    [
      "received bytes",
      { bodyBytes: BOUNDS.maxRequestBytes + 1 },
      "record-scope-budget-stop",
    ],
    [
      "hosted tool",
      { extra: { tools: [{ type: "web_search" }] } },
      "forward-refused",
    ],
  ] as const) {
    const root = await mkdtemp(join(tmpdir(), "scope-bounded-forward-"));
    try {
      const { send, forwarded } = await boundedGate(2, 0, root, {
        prices: agentPrices,
      });
      const response = await send(options);
      assert.equal(response.status, text ? 403 : 200, label);
      if (text) assert.equal(response.text, text, label);
      assert.equal(forwarded(), text ? 0 : 1, label);
      if (text) assert.equal((await send()).status, 403, `${label}: stopped`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("a bounded agent body that bills beyond its bytes and output cap is screened, family by family", () => {
  const cap = 100;
  for (const [wire, body, reason] of [
    ["responses", { input: "Hi", tools: [{ type: "function" }] }, undefined],
    ["responses", { tools: [{ type: "custom" }] }, undefined],
    ["responses", { tools: [{ type: "file_search" }] }, "hosted tool"],
    ["chat-completions", { tools: [{ type: "function" }] }, undefined],
    ["chat-completions", { tools: [{ type: "web_search" }] }, "hosted tool"],
    ["messages", { tools: [{ name: "shell" }] }, undefined],
    ["messages", { tools: [{ type: "custom" }] }, undefined],
    ["messages", { tools: [{ type: "web_search_tool" }] }, "hosted tool"],
    ["messages", { mcp_servers: [] }, "hosted tool"],
    ["generate-content", { tools: [{ functionDeclarations: [] }] }, undefined],
    ["generate-content", { tools: [{ googleSearch: {} }] }, "hosted tool"],
    ["responses", { previous_response_id: null }, undefined],
    ["responses", { previous_response_id: "resp" }, "server-held context"],
    ["responses", { conversation: "conv" }, "server-held context"],
    ["responses", { prompt: { id: "pmpt" } }, "server-held context"],
    ["generate-content", { cachedContent: "cache" }, "server-held context"],
    [
      "responses",
      { input: [{ content: [{ type: "input_image", image_url: "data:x" }] }] },
      "content",
    ],
    [
      "responses",
      {
        input: [{ content: [{ type: "input_image", image_url: "https://x" }] }],
      },
      "content",
    ],
    [
      "responses",
      { input: [{ content: [{ type: "input_file", file_id: "file" }] }] },
      "content",
    ],
    [
      "chat-completions",
      {
        messages: [
          { content: [{ type: "image_url", image_url: { url: "https://x" } }] },
        ],
      },
      "content",
    ],
    [
      "chat-completions",
      { messages: [{ content: [{ type: "file", file: { file_id: "f" } }] }] },
      "content",
    ],
    [
      "messages",
      {
        messages: [
          { content: [{ type: "image", source: { type: "base64" } }] },
        ],
      },
      "content",
    ],
    [
      "messages",
      {
        messages: [
          { content: [{ type: "document", source: { type: "url" } }] },
        ],
      },
      "content",
    ],
    [
      "generate-content",
      { contents: [{ parts: [{ fileData: { fileUri: "gs://x" } }] }] },
      "content",
    ],
    [
      "responses",
      { input: [{ type: "item_reference", id: "msg" }] },
      "content",
    ],
    [
      "responses",
      { input: [{ content: [{ type: "input_audio", input_audio: {} }] }] },
      "content",
    ],
    ...["audio_url", "video_url", "input_audio"].map(
      (type) =>
        [
          "chat-completions",
          { messages: [{ content: [{ type, [type]: { url: "https://x" } }] }] },
          "content",
        ] as const,
    ),
    [
      "chat-completions",
      { messages: [{ role: "assistant", content: null, tool_calls: [] }] },
      undefined,
    ],
    [
      "generate-content",
      { contents: [{ parts: [{ inlineData: { data: "AAAA" } }] }] },
      "content",
    ],
    [
      "responses",
      {
        tools: [
          {
            type: "namespace",
            tools: [
              { type: "function" },
              { type: "namespace", tools: [{ type: "custom" }] },
            ],
          },
        ],
      },
      undefined,
    ],
    [
      "responses",
      { tools: [{ type: "namespace", tools: [{ type: "web_search" }] }] },
      "hosted tool",
    ],
    ["responses", { tools: [{ type: "namespace" }] }, "hosted tool"],
    [
      "chat-completions",
      { tools: [{ type: "namespace", tools: [] }] },
      "hosted tool",
    ],
    [
      "generate-content",
      { generationConfig: { responseModalities: ["TEXT"] } },
      undefined,
    ],
    [
      "generate-content",
      { generationConfig: { responseModalities: ["TEXT", "IMAGE"] } },
      "modalities",
    ],
    [
      "generate-content",
      { generationConfig: { thinkingConfig: { thinkingBudget: -1 } } },
      "thinking budget",
    ],
    [
      "generate-content",
      { generationConfig: { thinkingConfig: { thinkingBudget: 0 } } },
      undefined,
    ],
    [
      "generate-content",
      { generationConfig: { thinkingConfig: { thinkingLevel: "low" } } },
      undefined,
    ],
    // A level is held at the deployment's max output, not screened.
    [
      "generate-content",
      {
        generationConfig: {
          thinkingConfig: { thinkingLevel: "low", thinkingBudget: 0 },
        },
      },
      undefined,
    ],
    // Against the clamped max_tokens, not the run's cap.
    [
      "messages",
      { max_tokens: cap - 10, thinking: { budget_tokens: cap - 20 } },
      undefined,
    ],
    [
      "messages",
      { max_tokens: cap - 10, thinking: { budget_tokens: cap - 10 } },
      "thinking budget",
    ],
    [
      "messages",
      { max_tokens: cap * 10, thinking: { budget_tokens: cap } },
      "thinking budget",
    ],
    // Request fields outside each wire's allowlist.
    ["messages", { speed: "fast" }, "field"],
    ["messages", { container: "c1" }, "field"],
    ["messages", { fallbacks: [] }, "field"],
    ["messages", { inference_geo: "us" }, "field"],
    ["messages", { context_management: { edits: [] } }, "field"],
    ["messages", { output_config: { effort: "low" } }, undefined],
    ["messages", { output_config: { task_budget: 1 } }, "field"],
    ["chat-completions", { web_search_options: {} }, "field"],
    [
      "chat-completions",
      { modalities: ["text", "audio"], audio: { voice: "v" } },
      "field",
    ],
    ["chat-completions", { audio: { voice: "v" } }, "field"],
    ["chat-completions", { prediction: { type: "content" } }, "field"],
    ["responses", { background: true }, "field"],
    ["responses", { unreviewed_field: 1 }, "field"],
    ["responses", { include: ["reasoning.encrypted_content"] }, undefined],
    ["responses", { include: ["web_search_call.action.sources"] }, "field"],
    ["responses", { include: ["file_search_call.results"] }, "field"],
    ["responses", { include: "reasoning.encrypted_content" }, "field"],
    ["generate-content", { generationConfig: { speechConfig: {} } }, "field"],
    ["generate-content", { unreviewedField: 1 }, "field"],
    ["chat-completions", { n: 1 }, undefined],
    ["chat-completions", { n: 2 }, "candidates"],
    [
      "generate-content",
      { generationConfig: { candidateCount: 2 } },
      "candidates",
    ],
    ["responses", { service_tier: "auto" }, undefined],
    ["responses", { service_tier: "default" }, undefined],
    ["responses", { service_tier: "priority" }, "service tier"],
    ["messages", { thinking: { budget_tokens: cap - 1 } }, undefined],
    ["messages", { thinking: { budget_tokens: cap } }, "thinking budget"],
    [
      "generate-content",
      { generationConfig: { thinkingConfig: { thinkingBudget: cap } } },
      undefined,
    ],
    [
      "generate-content",
      { generationConfig: { thinkingConfig: { thinkingBudget: cap + 1 } } },
      "thinking budget",
    ],
  ] as const)
    assert.equal(
      unboundedBilling(wire, body, cap),
      reason,
      `${wire} ${JSON.stringify(body)}`,
    );
});

test("a bounded cell's worst case multiplies attempts and takes each provider's figure, the cell's being the dearest", async () => {
  // An invented two-attempt Group over every test deployment serving the
  // agent Group's Responses operation, of more than one provider.
  const memberIds = [
    ...new Set(
      testAuthority.deploymentGroups
        .filter(
          (entry) =>
            singleWireOperation(entry).operationId ===
              singleWireOperation(agentGroup).operationId &&
            singleWireOperation(entry).providerDialectId === "openai.responses",
        )
        .flatMap((entry) => entry.deploymentIds),
    ),
  ];
  const multi = {
    ...agentGroup,
    deploymentIds: memberIds,
    totalNativeAttemptCeiling: 2,
  };
  const providerCount = new Set(
    memberIds.map(
      (id) =>
        testAuthority.deployments.find((entry) => entry.deploymentId === id)!
          .providerId,
    ),
  ).size;
  assert.ok(
    providerCount > 1 && memberIds.length > providerCount,
    "more than one provider, one of them with several members",
  );
  const scope: Scope = {
    ...agentScope,
    cells: [agentScope.cells[0]!],
    authority: {
      ...testAuthority,
      deploymentGroups: testAuthority.deploymentGroups.map((entry) =>
        entry.groupId === multi.groupId ? multi : entry,
      ),
    },
    recordBounds: BOUNDS,
  };
  const [entry] = recordScopeEnvelope(scope);
  const attempts = entry!.nativeAttemptsPerRequest!;
  assert.ok(attempts > 1);
  // Invented input rates 1, 2, 3 ... per member, output always $5/M.
  const members = entry!.deployments!;
  const prices = new Map(
    members.map((member, index) => [
      guardEndpoint({
        provider: member.provider,
        wire: compiledWire({
          providerId: member.provider,
          providerDialectId: singleWireOperation(multi).providerDialectId,
        }).wire,
        model: member.model,
      }),
      compilePriceCard({ input: String(index + 1), output: "5" }),
    ]),
  );
  const perRequest = (index: number) =>
    (BOUNDS.maxRequestBytes * (index + 1) + BOUNDS.maxOutputTokens * 5) / 1e6;
  const expected: Record<string, number> = {};
  members.forEach((member, index) => {
    expected[member.provider] = Math.max(
      expected[member.provider] ?? 0,
      entry!.clientRequests * attempts * perRequest(index),
    );
  });
  const [worst] = recordScopeWorstCase(scope, prices);
  for (const [provider, usd] of Object.entries(expected))
    assert.ok(Math.abs(worst!.providerUsd[provider]! - usd) < 1e-12, provider);
  assert.ok(
    Math.abs(worst!.usd - Math.max(...Object.values(expected))) < 1e-12,
    "the dearest member, not the sum",
  );
  assert.throws(() => recordScopeWorstCase(scope, new Map()), /no guard price/);
});

// The recorded answers' own item types, sent back as history, and the
// Responses tool list the provider echoes from the real request.
test("fixture-shaped agent bodies pass the bounded screen, except a Responses tool list with web_search", async () => {
  const cap = 300;
  const fixture = async (path: string) =>
    Object.values(
      JSON.parse(
        await readFile(
          new URL(`../mock/fixtures/${path}`, import.meta.url),
          "utf8",
        ),
      ).responses as Record<string, { body: Record<string, unknown> }>,
    ).map((entry) => entry.body);
  const each = async (paths: string[]) =>
    (await Promise.all(paths.map(fixture))).flat();
  const keys = [
    "agent-seed",
    "agent-tool",
    "agent-post-tool",
    "agent-summarize",
  ];
  const responses = await each(
    keys.map((key) => `openai/responses/${key}.json`),
  );
  const output = responses.flatMap((body) => body.output as unknown[]);
  const input = [
    {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "x" }],
    },
    {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "x" }],
    },
    ...output,
    { type: "function_call_output", call_id: "c", output: "x" },
    { type: "custom_tool_call", call_id: "c", name: "n", input: "x" },
    { type: "custom_tool_call_output", call_id: "c", output: "x" },
    { type: "compaction", encrypted_content: "x" },
  ];
  const toolLists = responses.flatMap((body) =>
    Array.isArray(body.tools) && body.tools.length
      ? [body.tools as { type?: string }[]]
      : [],
  );
  // The top-level fields the gateway's Responses encoder sends for a Codex turn.
  const responsesFields = {
    model: "fixture-model",
    instructions: "x",
    stream: true,
    tool_choice: "auto",
    parallel_tool_calls: true,
    max_output_tokens: cap,
    reasoning: { effort: "medium", summary: "auto" },
    store: false,
    include: ["reasoning.encrypted_content"],
    text: { verbosity: "low" },
    prompt_cache_key: "x",
  };
  const hosted = (tools: { type?: string }[]) =>
    tools.some((tool) => tool.type === "web_search");
  assert.ok(toolLists.some(hosted), "a Codex tool list echoes web_search");
  assert.ok(
    toolLists.some((tools) => tools.some((tool) => tool.type === "namespace")),
    "a Codex tool list echoes a namespace",
  );
  for (const tools of toolLists) {
    assert.equal(
      unboundedBilling("responses", { ...responsesFields, input, tools }, cap),
      hosted(tools) ? "hosted tool" : undefined,
    );
    assert.equal(
      unboundedBilling(
        "responses",
        {
          ...responsesFields,
          input,
          tools: tools.filter((tool) => tool.type !== "web_search"),
        },
        cap,
      ),
      undefined,
    );
  }
  const anthropic = await each(
    keys.map((key) => `anthropic/messages/${key}.json`),
  );
  assert.equal(
    unboundedBilling(
      "messages",
      {
        model: "fixture-model",
        max_tokens: cap,
        stream: true,
        temperature: 1,
        tool_choice: { type: "auto" },
        thinking: { type: "enabled", budget_tokens: cap - 1 },
        output_config: { effort: "medium" },
        metadata: { user_id: "x" },
        system: [{ type: "text", text: "x" }],
        tools: [{ name: "shell", input_schema: {} }],
        messages: [
          { role: "user", content: "x" },
          ...anthropic.map((body) => ({
            role: "assistant",
            content: body.content,
          })),
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "t",
                content: [{ type: "text", text: "x" }],
              },
              { type: "redacted_thinking", data: "x" },
            ],
          },
        ],
      },
      cap,
    ),
    undefined,
  );
  const google = await each(
    keys.map((key) => `google/generate-content/${key}.json`),
  );
  assert.equal(
    unboundedBilling(
      "generate-content",
      {
        systemInstruction: { parts: [{ text: "x" }] },
        tools: [{ functionDeclarations: [] }],
        toolConfig: { functionCallingConfig: { mode: "AUTO" } },
        generationConfig: {
          temperature: 1,
          maxOutputTokens: cap,
          thinkingConfig: { thinkingBudget: cap, includeThoughts: true },
        },
        contents: [
          { role: "user", parts: [{ text: "x" }] },
          ...google.flatMap((body) =>
            (body.candidates as { content: unknown }[]).map(
              (entry) => entry.content,
            ),
          ),
          {
            role: "user",
            parts: [
              { functionResponse: { name: "n", response: {} } },
              { text: "x", thought: true },
            ],
          },
        ],
      },
      cap,
    ),
    undefined,
  );
  const chat = await each(
    [...keys, "agent-finish"].map(
      (key) => `fireworks/chat-completions/${key}.json`,
    ),
  );
  assert.equal(
    unboundedBilling(
      "chat-completions",
      {
        model: "fixture-model",
        stream: true,
        stream_options: { include_usage: true },
        max_completion_tokens: cap,
        max_tokens: cap,
        temperature: 1,
        tool_choice: "auto",
        parallel_tool_calls: true,
        reasoning_effort: "medium",
        tools: [{ type: "function", function: { name: "n" } }],
        messages: [
          { role: "system", content: "x" },
          { role: "user", content: [{ type: "text", text: "x" }] },
          ...chat.flatMap((body) =>
            (body.choices as { message: unknown }[]).map(
              (entry) => entry.message,
            ),
          ),
          { role: "tool", tool_call_id: "c", content: "x" },
        ],
      },
      cap,
    ),
    undefined,
  );
});

test("the dry run refuses a bounded plan whose request shapes pass a bound before the approval is claimed or the ledger opened", async () => {
  const unbounded = stirrupScope;
  const shapes = (
    await testPlan({ ...unbounded, recordBounds: BOUNDS })
  ).cells.flatMap((cell) => cell.requestShapes ?? []);
  assert.ok(shapes.length > 0, "the plan carries fixture request shapes");
  const largest = Math.max(
    ...shapes.map((shape) => Buffer.byteLength(JSON.stringify(shape.body))),
  );
  // Each shape's own bytes, before any cap is set, exceed this bound.
  const scope = {
    ...unbounded,
    recordBounds: { ...BOUNDS, maxRequestBytes: largest - 1 },
  };
  const root = await mkdtemp(join(tmpdir(), "scope-dry-run-"));
  try {
    const ledgerPath = join(root, "ledger.json");
    const { raw } = await boundedApproval(scope, { ledgerPath });
    const file = join(root, "approval.json");
    await writeFile(file, raw);
    let reached = false;
    await assert.rejects(
      withApprovedTestScope(
        scope,
        file,
        raw,
        async () => {
          reached = true;
        },
        { [SPEND_LEDGER_ENV]: ledgerPath, [SPEND_STOP_ENV]: "5" },
      ),
      /dry run refuses .*request bytes/,
    );
    assert.equal(reached, false);
    assert.deepEqual((await readdir(root)).sort(), ["approval.json"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the dry run attributes shapes to the client, refusing a cross-dialect Codex cell and a client with no recorded shape before the claim", async () => {
  const scope = {
    ...testScope([
      `agent-tool-turn::codex-cli::responses::${crossGroup.publicModelId}::strict`,
    ]),
    ...CODEX_ROOM,
  };
  const plan = await testPlan(scope);
  const [cell] = plan.cells;
  assert.ok(cell!.requestShapes!.length > 0, "Codex's own shapes, any wire");
  assert.ok(cell!.requestShapes!.every((shape) => shape.wire === "responses"));
  const root = await mkdtemp(join(tmpdir(), "scope-dry-run-client-"));
  try {
    const ledgerPath = join(root, "ledger.json");
    const { raw } = await boundedApproval(scope, { ledgerPath });
    const file = join(root, "approval.json");
    await writeFile(file, raw);
    await assert.rejects(
      withApprovedTestScope(
        scope,
        file,
        raw,
        async () => assert.fail("no run past a refused dry run"),
        { [SPEND_LEDGER_ENV]: ledgerPath, [SPEND_STOP_ENV]: "5" },
      ),
      /dry run refuses .*hosted tool/,
    );
    assert.deepEqual(await readdir(root), ["approval.json"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  // A bounded cell whose plan carries no shape for its client is refused.
  assert.throws(
    () =>
      assertRecordScopeDryRun(
        scope,
        {
          cells: plan.cells.map((entry) => ({ ...entry, requestShapes: [] })),
        },
        agentPrices,
      ),
    /no bounded request shape for codex-cli/,
  );
});

// Invented catalogue facts: a 10,000-token window, 2,000 tokens of output,
// $3/M input, $7/M output and $0.02 a search.
const LIMITS = { contextWindowTokens: 10_000, maxOutputTokens: 2_000 };
const searchPrices = new Map([
  [
    [...agentPrices.keys()][0]!,
    compilePriceCard({
      input: "3",
      output: "7",
      toolCalls: { web_search: "0.02" },
    }),
  ],
]);
const SEARCHES = 3;
const SEARCH_TURN_USD =
  (10_000 * 3) / 1e6 + (2_000 * 7) / 1e6 + SEARCHES * 0.02;

test("a declared, priced search is worst-cased per turn at the window, the max output and its fees, and refused when any fact is missing", async () => {
  // Each term on its own: a window of input, a whole output, the fees.
  assert.ok(Math.abs(SEARCH_TURN_USD - (0.03 + 0.014 + 0.06)) < 1e-12);
  const card = searchPrices.values().next().value!;
  const hosted = { hosted: ["web_search"], hostedCalls: { web_search: 3 } };
  const close = (actual: number | undefined, expected: number) =>
    assert.ok(
      actual !== undefined && Math.abs(actual - expected) < 1e-12,
      `${actual} vs ${expected}`,
    );
  close(boundedTurnUsd(card, "responses", LIMITS, 0, hosted), SEARCH_TURN_USD);
  const base = agentScope;
  const scope = {
    ...withLimits(base, LIMITS),
    recordBounds: { ...BOUNDS, hostedCalls: { web_search: SEARCHES } },
  };
  const envelope = recordScopeEnvelope(scope);
  const worst = recordScopeWorstCase(scope, searchPrices);
  worst.forEach((cell, index) =>
    close(
      cell.usd,
      envelope[index]!.clientRequests *
        envelope[index]!.nativeAttemptsPerRequest! *
        SEARCH_TURN_USD,
    ),
  );
  for (const [label, limits, prices, pattern] of [
    ["window", { maxOutputTokens: 2_000 }, searchPrices, /context window/],
    ["output", { contextWindowTokens: 10_000 }, searchPrices, /max output/],
    ["fee", LIMITS, agentPrices, /no hosted tool price for web_search/],
  ] as const)
    assert.throws(
      () =>
        recordScopeWorstCase(
          { ...withLimits(base, limits), recordBounds: scope.recordBounds },
          new Map(prices),
        ),
      pattern,
      label,
    );
  assert.throws(
    () =>
      recordScopeWorstCase(
        {
          ...scope,
          recordBounds: { ...BOUNDS, hostedCalls: { unreviewed_tool: 1 } },
        },
        searchPrices,
      ),
    /unknown hosted-call cap/,
  );
  // Undeclared, or declared off the Responses wire, it is refused.
  assert.equal(
    unboundedBilling("responses", { tools: [{ type: "web_search" }] }, 100),
    "hosted tool",
  );
  assert.equal(
    unboundedBilling("responses", { tools: [{ type: "web_search" }] }, 100, {
      web_search: 1,
    }),
    undefined,
  );
  assert.throws(
    () => boundedTurnUsd(card, "messages", LIMITS, 0, hosted),
    /not counted on the messages wire/,
  );
  assert.throws(
    () =>
      boundedTurnUsd(card, "responses", LIMITS, 0, {
        hosted: ["web_search"],
        hostedCalls: {},
      }),
    /no declared cap/,
  );
});

const searchAnswer = (calls: number) => ({
  id: "resp_synthetic",
  output: [
    ...Array.from({ length: calls }, (_, index) => ({
      type: "web_search_call",
      id: `ws_${index}`,
      status: "completed",
    })),
    { type: "message", content: [{ type: "output_text", text: "x" }] },
  ],
});

test("a search answer within its per-request cap lets the cell continue, and one over it stops later forwards, read whole or reassembled from a stream", async () => {
  const streamed = (calls: number) =>
    reassembleStream(
      "responses",
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: searchAnswer(calls),
      })}\n\n`,
    );
  for (const [label, answer, continues] of [
    ["within", searchAnswer(SEARCHES), true],
    ["over", searchAnswer(SEARCHES + 1), false],
    ["streamed within", streamed(SEARCHES), true],
    ["streamed over", streamed(SEARCHES + 1), false],
    ["unreadable", undefined, false],
  ] as const) {
    const root = await mkdtemp(join(tmpdir(), "scope-search-cap-"));
    try {
      const { send, spend, forwarded } = await boundedGate(2, 0, root, {
        recordBounds: { ...BOUNDS, hostedCalls: { web_search: SEARCHES } },
        limits: LIMITS,
        prices: searchPrices,
      });
      const extra = { tools: [{ type: "web_search" }] };
      // The calls this answer reports were already made and billed.
      assert.equal((await send({ extra, answer })).status, 200, label);
      const [entry] = spend.ledger().calls;
      assert.ok(Math.abs(entry!.holdUsd! - SEARCH_TURN_USD) < 1e-12, label);
      assert.equal((await send({ extra })).status, continues ? 200 : 403);
      assert.equal(forwarded(), continues ? 2 : 1, label);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  // Without the window and max output the gate refuses the search forward.
  const root = await mkdtemp(join(tmpdir(), "scope-search-facts-"));
  try {
    const { send, forwarded } = await boundedGate(2, 0, root, {
      recordBounds: { ...BOUNDS, hostedCalls: { web_search: SEARCHES } },
      limits: { contextWindowTokens: 10_000 },
      prices: searchPrices,
    });
    assert.equal(
      (await send({ extra: { tools: [{ type: "web_search" }] } })).text,
      "forward-refused",
    );
    assert.equal(forwarded(), 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a Gemini thinking level is held and worst-cased at the deployment's max output, and refused without it", async () => {
  const member = geminiMember;
  const base = testScope([
    `agent-tool-turn::stirrup-agent::responses::${geminiGroup.publicModelId}::strict`,
  ]);
  const limited = (limits: Limits): Scope => ({
    ...base,
    recordBounds: BOUNDS,
    authority: {
      ...base.authority!,
      deployments: base.authority!.deployments.map((entry) =>
        entry.deploymentId === member.deploymentId
          ? { ...entry, limits: { maxNativeAttempts: 1, ...limits } }
          : entry,
      ),
    },
  });
  const endpoint = guardEndpoint({
    provider: member.providerId,
    wire: "generate-content",
    model: member.upstreamModelId,
  });
  const card = compilePriceCard({ input: "3", output: "7" });
  const prices = new Map([[endpoint, card]]);
  // Bytes at a token each; the level's output and thoughts at 5,000 tokens.
  const thinking = (bytes: number) => (bytes * 3 + 5_000 * 7) / 1e6;
  // Without it: bytes, and the declared cap held twice for thoughts.
  const plain =
    (BOUNDS.maxRequestBytes * 3 + BOUNDS.maxOutputTokens * 2 * 7) / 1e6;
  const scope = limited({
    contextWindowTokens: 10_000,
    maxOutputTokens: 5_000,
  });
  const [entry] = recordScopeEnvelope(scope);
  const [worst] = recordScopeWorstCase(scope, prices);
  assert.ok(
    Math.abs(
      worst!.usd - entry!.clientRequests * thinking(BOUNDS.maxRequestBytes),
    ) < 1e-12,
  );
  const call = {
    provider: member.providerId,
    wire: "generate-content",
    model: member.upstreamModelId,
    body: {
      contents: [],
      generationConfig: { thinkingConfig: { thinkingLevel: "low" } },
    },
    bodyBytes: 400,
  };
  assert.ok(
    Math.abs(boundedExtraHold(scope)(call, card)! - thinking(400)) < 1e-12,
  );
  const unstated = limited({ contextWindowTokens: 10_000 });
  assert.throws(() => boundedExtraHold(unstated)(call, card), /max output/);
  const [unstatedWorst] = recordScopeWorstCase(unstated, prices);
  assert.ok(
    Math.abs(unstatedWorst!.usd - entry!.clientRequests * plain) < 1e-12,
  );
  assert.equal(
    boundedExtraHold(scope)({ ...call, body: { contents: [] } }, card),
    undefined,
  );
});

test("a bounded plan whose worst case passes its stop is refused before any claim or ledger is written", async () => {
  const scope = { ...stirrupScope, recordBounds: BOUNDS };
  const root = await mkdtemp(join(tmpdir(), "scope-over-stop-"));
  try {
    const ledgerPath = join(root, "ledger.json");
    const { raw } = await boundedApproval(scope, {
      ledgerPath,
      stopUsd: 1e-6,
    });
    const file = join(root, "approval.json");
    await writeFile(file, raw);
    await assert.rejects(
      withApprovedTestScope(
        scope,
        file,
        raw,
        async () => assert.fail("no run past an over-stop plan"),
        { [SPEND_LEDGER_ENV]: ledgerPath, [SPEND_STOP_ENV]: "0.000001" },
      ),
      /worst case exceeds/,
    );
    assert.deepEqual(await readdir(root), ["approval.json"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the dry run admits a Codex plan whose search is declared, priced and bounded, and refuses it without the max output", async () => {
  const base = agentScope;
  const run = async (limits: Limits) => {
    const scope: Scope = {
      ...withLimits(base, limits),
      ...CODEX_ROOM,
      recordBounds: {
        ...CODEX_ROOM.recordBounds,
        hostedCalls: { web_search: 1 },
      },
    };
    const plan = await testPlan(scope);
    return () => assertRecordScopeDryRun(scope, plan, searchPrices);
  };
  (await run(LIMITS))();
  assert.throws(
    await run({ contextWindowTokens: 10_000 }),
    /dry run refuses .*max output/,
  );
});

test("the dry run refuses a bounded Gemini cell whose deployment states no max output before any claim or ledger is written", async () => {
  const member = geminiMember.deploymentId;
  const base = testScope([
    `agent-tool-turn::stirrup-agent::responses::${geminiGroup.publicModelId}::strict`,
  ]);
  const limited = (limits: Limits): Scope => ({
    ...base,
    recordBounds: BOUNDS,
    authority: {
      ...base.authority!,
      deployments: base.authority!.deployments.map((entry) =>
        entry.deploymentId === member
          ? { ...entry, limits: { maxNativeAttempts: 1, ...limits } }
          : entry,
      ),
    },
  });
  const stated = limited({
    contextWindowTokens: 10_000,
    maxOutputTokens: 5_000,
  });
  assertRecordScopeDryRun(stated, await testPlan(stated), agentPrices);
  const scope = limited({ contextWindowTokens: 10_000 });
  const root = await mkdtemp(join(tmpdir(), "scope-dry-run-gemini-"));
  try {
    const ledgerPath = join(root, "ledger.json");
    const { raw } = await boundedApproval(scope, { ledgerPath });
    const file = join(root, "approval.json");
    await writeFile(file, raw);
    await assert.rejects(
      withApprovedTestScope(
        scope,
        file,
        raw,
        async () => assert.fail("no run past a refused dry run"),
        { [SPEND_LEDGER_ENV]: ledgerPath, [SPEND_STOP_ENV]: "5" },
      ),
      /dry run refuses .*thinking level needs the deployment's max output/,
    );
    assert.deepEqual(await readdir(root), ["approval.json"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
