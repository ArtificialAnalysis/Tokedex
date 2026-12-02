import assert from "node:assert/strict";
import { test } from "vitest";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { resolveScope } from "../mock/scope.ts";
import {
  recordScopePreview,
  validateRecordSlugs,
} from "../mock/record-selection.ts";
import {
  withApprovedRecordScope,
  recordScopeSpend,
} from "../mock/run-record-scope.ts";
import {
  recordPlanDigest,
  recordScopeEnvelope,
  recordScopeGate,
  validateRecordScopeApproval,
  type RecordScopeApproval,
} from "../mock/record-scope-approval.ts";
import {
  GUARD_OUTPUT_CAP,
  previewReservation,
  SPEND_LEDGER_ENV,
  SPEND_STOP_ENV,
} from "../mock/spend-guard.ts";
import {
  INDEX_GROUPS_RECORD_SCOPE,
  INDEX_GROUPS_RECORD_ENV,
  INDEX_GROUPS_RECORD_DOLLAR_LIMITS,
  withIndexGroupsRecordBindings,
} from "../matrix/index-groups-record-cells.ts";
import { startMockProxy } from "../mock/server.ts";
import { startCompiledGatewayTarget } from "../targets/gateway-compiled.ts";
import { listenLoopback, closeServer } from "../targets/http.ts";
import { LOCAL_PLACEHOLDER } from "../mock/providers.ts";
import { protocolPath, type ResponsePayload } from "../scenarios/bodies.ts";
import { TOOL_MARKER } from "../config/markers.ts";
import { toolPrompt } from "../scenarios/prompts.ts";
import { classifyExchange } from "../mock/classify.ts";
import { harnessEnvironment } from "../mock/run-shared.ts";
import { memberBindingsFrom } from "../targets/slug-bindings.ts";
import { INTEGRATION_ROOT } from "../config/paths.ts";
import { cellKey, type MatrixCell } from "../matrix/cells.ts";
import type { Scope } from "../mock/types.ts";

const setup = async () => {
  const scope = await resolveScope(INDEX_GROUPS_RECORD_SCOPE, {
    targetKind: "gateway-compiled",
    record: true,
    environment: {},
  });
  return { scope, plan: await recordScopePreview(scope) };
};
const sha = (raw: string) => createHash("sha256").update(raw).digest("hex");

function approval(
  scope: Scope,
  plan: Awaited<ReturnType<typeof recordScopePreview>>,
  ledgerPath: string,
  overrides: Partial<RecordScopeApproval> = {},
): RecordScopeApproval {
  const providers = [
    ...new Set(
      plan.cells.flatMap((cell) =>
        cell.deployments.map((member) => member.provider),
      ),
    ),
  ];
  return {
    schema: "aa-router.record-scope-approval/v1",
    operator: "synthetic-test-only",
    reference: "not-a-human-capture-approval",
    sourceDigest: plan.sourceDigest,
    planSha256: recordPlanDigest(plan),
    notBefore: "2020-01-01T00:00:00Z",
    expiresAt: "2100-01-01T00:00:00Z",
    ledgerPath,
    stopUsd: INDEX_GROUPS_RECORD_DOLLAR_LIMITS.freshLedger,
    providerStopsUsd: { openai: 2 },
    providerPriorUsd: Object.fromEntries(
      providers.map((provider) => [
        provider,
        provider === "openai" ? 0.025302 : 0,
      ]),
    ),
    slugs: [...new Set(scope.cells.map((cell) => cell.slug))],
    envelope: recordScopeEnvelope(scope),
    ...overrides,
  };
}

function agentBody(
  cell: MatrixCell,
  model: string,
  first?: ResponsePayload,
  padding = "",
) {
  const finish = cell.client === "stirrup-agent";
  const parameters = {
    type: "object",
    properties: { command: { type: "string" } },
    required: ["command"],
    additionalProperties: false,
  };
  if (cell.protocol === "messages")
    return {
      model,
      max_tokens: 2048,
      messages: [
        { role: "user", content: toolPrompt() + padding },
        ...(first
          ? [
              { role: "assistant", content: first.content },
              {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: "fixture-tool",
                    content: TOOL_MARKER,
                  },
                ],
              },
            ]
          : []),
      ],
      tools: [
        {
          name: "fixture_shell",
          description: "Synthetic shell",
          input_schema: parameters,
        },
      ],
    };
  return {
    model,
    max_output_tokens: 2048,
    store: false,
    input: [
      { role: "user", content: toolPrompt() + padding },
      ...(first
        ? [
            ...(first.output as unknown[]),
            {
              type: "function_call_output",
              call_id: "fixture-tool",
              output: TOOL_MARKER,
            },
          ]
        : []),
    ],
    tools: [
      {
        type: "function",
        name: "fixture_shell",
        description: "Synthetic shell",
        parameters,
        strict: true,
      },
      ...(finish
        ? [
            {
              type: "function",
              name: "finish",
              description: "Finish",
              parameters,
              strict: true,
            },
          ]
        : []),
    ],
  };
}

test("named record approval and child wiring forward only reviewed native coordinates, then refuse an exhausted/reopened envelope", async () => {
  const { scope, plan } = await setup();
  const root = await mkdtemp(join(tmpdir(), "index-record-offline-"));
  const observed: {
    provider: string;
    wire: string;
    model: string;
    key: string | undefined;
    body: Record<string, unknown>;
  }[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<
        string,
        unknown
      >;
      const wire =
        request.url === "/v1/messages"
          ? "messages"
          : request.url === "/v1/responses"
            ? "responses"
            : "chat-completions";
      const key = classifyExchange(wire, body);
      observed.push({
        provider: wire === "messages" ? "anthropic" : "openai",
        wire,
        model: String(body.model),
        key,
        body,
      });
      const tool = key === "agent-tool";
      const text = `Synthetic ${TOOL_MARKER}, violet-731; 97 is prime.`;
      const result =
        wire === "messages"
          ? {
              id: "fixture-message",
              type: "message",
              role: "assistant",
              model: body.model,
              content: tool
                ? [
                    {
                      type: "tool_use",
                      id: "fixture-tool",
                      name: "fixture_shell",
                      input: { command: `printf ${TOOL_MARKER}` },
                    },
                  ]
                : [{ type: "text", text }],
              stop_reason: tool ? "tool_use" : "end_turn",
              usage: { input_tokens: 1, output_tokens: 1 },
            }
          : wire === "responses"
            ? {
                id: `resp_fixture_${observed.length}`,
                object: "response",
                status: "completed",
                model: body.model,
                output: tool
                  ? [
                      {
                        type: "function_call",
                        id: "fc_fixture",
                        call_id: "fixture-tool",
                        name: "fixture_shell",
                        arguments: JSON.stringify({
                          command: `printf ${TOOL_MARKER}`,
                        }),
                      },
                    ]
                  : [
                      {
                        id: "msg_fixture",
                        type: "message",
                        role: "assistant",
                        status: "completed",
                        content: [{ type: "output_text", text }],
                      },
                    ],
                usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
              }
            : {
                id: "fixture-chat",
                choices: [
                  {
                    index: 0,
                    message: { role: "assistant", content: text },
                    finish_reason: "stop",
                  },
                ],
                usage: {
                  prompt_tokens: 1,
                  completion_tokens: 1,
                  total_tokens: 2,
                },
              };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(result));
    });
  });
  const origin = await listenLoopback(server);
  const ledgerPath = join(root, "ledger.json");
  const approved = approval(scope, plan, ledgerPath);
  const raw = JSON.stringify(approved);
  const file = join(root, "approval.json");
  await writeFile(file, raw);
  const environment = {
    [SPEND_LEDGER_ENV]: ledgerPath,
    [SPEND_STOP_ENV]: String(approved.stopUsd),
  };
  try {
    await withApprovedRecordScope(
      scope,
      approved.slugs,
      file,
      sha(raw),
      async ({ gate, spend }) => {
        const proxy = await startMockProxy({
          mode: "record",
          recordingPath: join(root, "synthetic-recordings.jsonl"),
          upstreamBases: { anthropic: origin, openai: origin },
          credentials: {
            ANTHROPIC_API_KEY: LOCAL_PLACEHOLDER,
            OPENAI_API_KEY: LOCAL_PLACEHOLDER,
          },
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
          const child = harnessEnvironment(target, "synthetic-index-child", {
            indexGroupsRecord: true,
            memberBindings: scope.memberBindings,
            requestBudgets: scope.requestBudgets,
            recordSelection: { slugs: approved.slugs, cellIds: scope.cellIds },
          });
          assert.equal(child[INDEX_GROUPS_RECORD_ENV], "1");
          const childBindings = withIndexGroupsRecordBindings(
            new Map(),
            scope.authority,
            memberBindingsFrom(child),
          );
          const lastBodies = new Map<string, Record<string, unknown>>();
          const send = async (
            cell: MatrixCell,
            body: unknown,
            selectedTarget = target,
          ) => {
            return fetch(
              `${selectedTarget.baseUrl}${protocolPath(cell.protocol)}`,
              {
                method: "POST",
                headers: {
                  authorization: `Bearer ${selectedTarget.bearer}`,
                  "content-type": "application/json",
                  "x-tokedex-record-cell": cell.id,
                  "x-tokedex-fidelity-policy": "strict",
                },
                body: JSON.stringify(body),
              },
            );
          };
          for (const cell of scope.cells) {
            const binding = childBindings.get(cell.slug)!;
            assert.ok(binding.kind !== "unbound");
            const firstBody = agentBody(cell, binding.requestModel);
            const first = await send(cell, firstBody);
            const payload = (await first.json()) as Record<string, unknown>;
            assert.equal(
              first.status,
              200,
              `${cell.id}: ${JSON.stringify(payload)}`,
            );
            const body = agentBody(cell, binding.requestModel, payload);
            const second = await send(cell, body);
            assert.equal(
              second.status,
              200,
              `${cell.id}: ${await second.text()}`,
            );
            lastBodies.set(cell.id, body);
          }
          const tuple = (row: {
            provider: string;
            wire: string;
            model: string;
            key?: string;
          }) => JSON.stringify([row.provider, row.wire, row.model, row.key]);
          assert.deepEqual(
            new Set(observed.map(tuple)),
            new Set(
              plan.cells.flatMap((cell) => cell.fixtureCoordinates).map(tuple),
            ),
          );
          for (const cell of scope.cells.filter(
            (cell) => cell.scenario === "agent-tool-turn",
          )) {
            const body = { ...lastBodies.get(cell.id)! };
            const wire = plan.cells.find((entry) => entry.cellId === cell.id)!
              .deployments[0]!.wire;
            if (wire === "messages")
              body[
                cell.protocol === "messages"
                  ? "max_tokens"
                  : "max_output_tokens"
              ] = 3072;
            else delete body.max_output_tokens;
            const third = await send(cell, body);
            assert.equal(
              third.status,
              200,
              `${cell.id}: ${await third.text()}; ${JSON.stringify(proxy.takeRecordRefusals())}`,
            );
            assert.equal(
              observed.at(-1)!.body[
                wire === "messages" ? "max_tokens" : "max_output_tokens"
              ],
              wire === "messages" ? 3072 : GUARD_OUTPUT_CAP,
            );
          }
          assert.equal(observed.length, scope.clientRequestCeiling);
          assert.equal(spend.ledger().calls.length, scope.clientRequestCeiling);
          assert.equal(
            spend.ledger().maxForwardCalls,
            scope.clientRequestCeiling,
          );
          // Even an adversary rebuilding only the HTTP gate cannot replenish the shared ledger.
          const exhausted = recordScopeGate(
            scope,
            approved,
            recordScopeSpend(scope, environment),
            plan,
          );
          // Use a second proxy so the real recorder reserves through the reopened ledger's guard.
          const exhaustedProxy = await startMockProxy({
            mode: "record",
            recordingPath: join(root, "exhausted.jsonl"),
            upstreamBases: { anthropic: origin, openai: origin },
            credentials: {
              ANTHROPIC_API_KEY: LOCAL_PLACEHOLDER,
              OPENAI_API_KEY: LOCAL_PLACEHOLDER,
            },
            beforeForward: exhausted.beforeForward,
            spend: exhausted.spend,
          });
          const exhaustedTarget = await startCompiledGatewayTarget({
            environment: {},
            providerProxyOrigin: exhaustedProxy.origin,
            captureObserver: exhausted.captureObserver,
            captureRequest: exhausted.captureRequest,
          });
          try {
            const cell = scope.cells[0]!;
            const refused = await send(
              cell,
              agentBody(
                cell,
                approved.envelope.find((entry) => entry.cellId === cell.id)!
                  .requestModel!,
              ),
              exhaustedTarget,
            );
            assert.ok(refused.status >= 400, await refused.text());
            assert.equal(observed.length, scope.clientRequestCeiling);
          } finally {
            await exhaustedTarget.stop();
            await exhaustedProxy.drain();
            await exhaustedProxy.close();
          }
          const claim = JSON.parse(
            await readFile(`${ledgerPath}.record-scope-approval.json`, "utf8"),
          );
          assert.equal(claim.approvalSha256, sha(raw));
          assert.equal(claim.claimed, true);
        } finally {
          await target.stop();
          await proxy.drain();
          await proxy.close();
        }
      },
      environment,
    );
    let ran = false;
    await assert.rejects(
      withApprovedRecordScope(
        scope,
        approved.slugs,
        file,
        sha(raw),
        async () => {
          ran = true;
        },
        environment,
      ),
      /unused ledger|EEXIST/,
    );
    assert.equal(ran, false);
    assert.equal(observed.length, scope.clientRequestCeiling);
  } finally {
    await closeServer(server);
    await rm(root, { recursive: true, force: true });
  }
});

test("named index approval refuses changed bindings, scenarios and scope; unrelated approval remains curl-only", async () => {
  const { scope, plan } = await setup();
  validateRecordSlugs(
    [...new Set(scope.cells.map((cell) => cell.slug))],
    scope.authority!,
    scope,
  );
  assert.throws(
    () =>
      validateRecordSlugs(
        [...new Set(scope.cells.map((cell) => cell.slug))],
        scope.authority!,
      ),
    /not an exact enabled public Group/,
  );
  const binding = new Map(scope.bindings);
  binding.set(scope.cells[0]!.slug, {
    slug: scope.cells[0]!.slug,
    kind: "stand-in",
    requestModel: "fixture/unapproved",
  });
  const oldCells: MatrixCell[] = Array.from({ length: 3 }, (_, index) => ({
    ...scope.cells[0]!,
    id: `fixture-old-anthropic-${index}`,
    slug: `fixture/old-subject-${index}`,
    scenario: "agent-tool-turn",
    client: index === 0 ? "claude-cli" : "stirrup-agent",
    protocol: index === 0 ? "messages" : "responses",
  }));
  const completedCurlCells = ["chat-completions", "responses"].map(
    (protocol): MatrixCell => {
      const cell = {
        ...scope.cells[0]!,
        scenario: "non-agent-transcript-replay",
        client: "curl",
        protocol,
      };
      return { ...cell, id: cellKey(cell) };
    },
  );
  assert.throws(
    () =>
      withIndexGroupsRecordBindings(new Map(), scope.authority, {
        ...scope.memberBindings,
        "fixture/anthropic": "fixture/unapproved",
      }),
    /binding mismatch/,
  );
  for (const changed of [
    { ...scope, bindings: binding },
    { ...scope, cells: [...oldCells, ...scope.cells] },
    { ...scope, cells: [...completedCurlCells, ...scope.cells] },
    { ...scope, cells: scope.cells.slice(0, 1) },
    {
      ...scope,
      requestBudgets: {
        ...scope.requestBudgets,
        "non-agent-transcript-replay": 2,
      },
    },
    {
      ...scope,
      cells: [...scope.cells, { ...scope.cells[0]!, id: "fixture-extra" }],
    },
    {
      ...scope,
      requestBudgets: { ...scope.requestBudgets, "agent-tool-turn": 4 },
    },
    {
      ...scope,
      cells: scope.cells.map((cell, index) =>
        index === 0 ? { ...cell, scenario: "agent-native-compaction" } : cell,
      ),
    },
    { ...scope, name: "fixture-unapproved-agent-scope" },
  ]) {
    const value = approval(changed, plan, "/synthetic/never-opened.json");
    const raw = JSON.stringify(value);
    assert.throws(
      () =>
        validateRecordScopeApproval(raw, sha(raw), {
          scope: changed,
          plan,
          slugs: value.slugs,
          sourceDigest: plan.sourceDigest,
          ledgerPath: value.ledgerPath,
        }),
      /binding mismatch|reviewed named plan|supports only maintained strict native curl/,
    );
  }
  const invalidApprovals: readonly Partial<RecordScopeApproval>[] = [
    { stopUsd: 2.01 },
    { providerStopsUsd: { anthropic: 3.3, openai: 2 } },
    { providerStopsUsd: { openai: 2.01 } },
    { providerStopsUsd: {} },
    { providerPriorUsd: {} },
    { providerPriorUsd: { openai: 0.025301 } },
    { providerPriorUsd: { openai: 0.010373 } },
    { providerPriorUsd: { openai: null as unknown as number } },
    { providerPriorUsd: { anthropic: 0.66, openai: 0.025302 } },
    { providerPriorUsd: { openai: 0.025302, fixture: -100 } },
  ];
  for (const overrides of invalidApprovals) {
    const value = approval(
      scope,
      plan,
      "/synthetic/never-opened.json",
      overrides,
    );
    const raw = JSON.stringify(value);
    assert.throws(
      () =>
        validateRecordScopeApproval(raw, sha(raw), {
          scope,
          plan,
          slugs: value.slugs,
          sourceDigest: plan.sourceDigest,
          ledgerPath: value.ledgerPath,
        }),
      /reviewed dollar ceilings|prior liability/,
    );
  }
  // A previous four-cell approval cannot authorize this narrowed recovery.
  const current = approval(scope, plan, "/synthetic/never-opened.json");
  const context = {
    scope,
    plan,
    slugs: current.slugs,
    sourceDigest: plan.sourceDigest,
    ledgerPath: current.ledgerPath,
  };
  const raw = JSON.stringify(current);
  assert.deepEqual(
    validateRecordScopeApproval(raw, sha(raw), context),
    current,
  );
  for (const overrides of [
    {
      sourceDigest:
        "0cd7bcf9473c69271608e288ab6f7da93d361317fd38f915c09e5af53ddcea7b",
    },
    {
      planSha256:
        "795b042508acc373e4ee1d5b6b162419e1521b32d6777d90ac3e3d3049b94478",
    },
    {
      envelope: [
        { ...current.envelope[0]!, cellId: "fixture-completed-curl-chat" },
        { ...current.envelope[0]!, cellId: "fixture-completed-curl-responses" },
        ...current.envelope,
      ],
    },
  ]) {
    const stale = JSON.stringify({ ...current, ...overrides });
    assert.throws(
      () => validateRecordScopeApproval(stale, sha(stale), context),
      /approval source, plan, cells, bindings, envelope, budget or expiry mismatch/,
    );
  }
});

test("ordinary recording cannot invoke the named scope without its own approval", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "mock/run-mockgen.ts",
      "--scope",
      INDEX_GROUPS_RECORD_SCOPE,
      "--target",
      "gateway-compiled",
    ],
    {
      cwd: INTEGRATION_ROOT,
      env: {
        PATH: process.env.PATH,
        ...(process.env.NODE_OPTIONS
          ? { NODE_OPTIONS: process.env.NODE_OPTIONS }
          : {}),
      },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  assert.equal(result.error, undefined);
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /requires its own reviewed record scope approval/,
  );
});

test("named dynamic-body reservations refuse provider/global overspend, bad requests and retries before another observable forward", async () => {
  const { scope, plan } = await setup();
  const holds = plan.cells.flatMap((entry) =>
    entry.knownNativeRequests.map((known) => ({
      provider: entry.deployments[0]!.provider,
      hold: known.reservation.holdUsd,
    })),
  );
  for (const mode of [
    "provider-stop",
    "global-stop",
    "prior-provider-stop",
    "wrong-model",
    "wrong-cell",
    "wrong-first-key",
    "wrong-post-tool-key",
    "failed-forward",
  ] as const) {
    const cell = scope.cells.find((cell) => cell.client === "codex-cli")!;
    const envelope = recordScopeEnvelope(scope).find(
      (entry) => entry.cellId === cell.id,
    )!;
    const provider = envelope.deployments![0]!.provider;
    const expectedForwards =
      mode === "failed-forward" || mode === "wrong-post-tool-key" ? 1 : 0;
    const root = await mkdtemp(join(tmpdir(), "index-refusal-"));
    let forwards = 0;
    const server = createServer((_request, response) => {
      forwards++;
      if (mode === "wrong-post-tool-key") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            id: "resp_fixture_tool",
            object: "response",
            status: "completed",
            model: envelope.deployments![0]!.model,
            output: [
              {
                type: "function_call",
                id: "fc_fixture",
                call_id: "fixture-tool",
                name: "fixture_shell",
                arguments: JSON.stringify({ command: `printf ${TOOL_MARKER}` }),
              },
            ],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          }),
        );
        return;
      }
      response.writeHead(503, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "api_error",
            message: "synthetic provider unavailable",
          },
        }),
      );
    });
    const origin = await listenLoopback(server);
    const ledgerPath = join(root, "ledger.json");
    const value = approval(scope, plan, ledgerPath);
    if (mode === "provider-stop")
      value.providerStopsUsd[provider] =
        holds
          .filter((entry) => entry.provider === provider)
          .reduce((sum, entry) => sum + entry.hold, 0) +
        value.providerPriorUsd[provider]! +
        0.01;
    if (mode === "global-stop")
      value.stopUsd = holds.reduce((sum, entry) => sum + entry.hold, 0) + 0.01;
    if (mode === "prior-provider-stop") value.providerPriorUsd.openai = 1.95;
    const raw = JSON.stringify(value);
    const file = join(root, "approval.json");
    await writeFile(file, raw);
    const environment = {
      [SPEND_LEDGER_ENV]: ledgerPath,
      [SPEND_STOP_ENV]: String(value.stopUsd),
    };
    try {
      await withApprovedRecordScope(
        scope,
        value.slugs,
        file,
        sha(raw),
        async ({ gate, spend }) => {
          const proxy = await startMockProxy({
            mode: "record",
            recordingPath: join(root, "synthetic.jsonl"),
            upstreamBases: { anthropic: origin, openai: origin },
            credentials: {
              ANTHROPIC_API_KEY: LOCAL_PLACEHOLDER,
              OPENAI_API_KEY: LOCAL_PLACEHOLDER,
            },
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
            const send = (body: unknown, id = cell.id) =>
              fetch(`${target.baseUrl}${protocolPath(cell.protocol)}`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${target.bearer}`,
                  "content-type": "application/json",
                  "x-tokedex-record-cell": id,
                  "x-tokedex-fidelity-policy": "strict",
                },
                body: JSON.stringify(body),
              });
            let padding = "";
            if (mode.endsWith("stop")) {
              let bytes = 1024;
              for (;;) {
                assert.ok(
                  bytes <= 4 * 1024 * 1024,
                  "synthetic refusal body must stay bounded",
                );
                padding = "x".repeat(bytes);
                // Use only the known user content as a conservative lower bound;
                // the real encoder also sends tools and native request framing.
                const body = agentBody(
                  cell,
                  envelope.deployments![0]!.model,
                  undefined,
                  padding,
                );
                const hold = previewReservation({
                  provider,
                  wire: "responses",
                  model: body.model,
                  body,
                  bodyBytes: Buffer.byteLength(JSON.stringify(body)),
                }).holdUsd;
                const stop =
                  mode === "global-stop"
                    ? value.stopUsd
                    : value.providerStopsUsd[provider]! -
                      value.providerPriorUsd[provider]!;
                if (hold > stop) {
                  if (mode === "prior-provider-stop") {
                    assert.ok(
                      hold + value.providerPriorUsd[provider]! >
                        value.providerStopsUsd[provider]!,
                    );
                    assert.ok(hold < value.stopUsd);
                  }
                  break;
                }
                bytes =
                  mode === "prior-provider-stop" ? bytes + 1024 : bytes * 2;
              }
            }
            let body: Record<string, unknown> = agentBody(
              cell,
              mode === "wrong-model"
                ? "fixture/unapproved"
                : envelope.requestModel!,
              undefined,
              padding,
            );
            if (mode === "wrong-first-key") {
              body = agentBody(cell, envelope.requestModel!, {
                output: [
                  {
                    type: "function_call",
                    id: "fc_fixture",
                    call_id: "fixture-tool",
                    name: "fixture_shell",
                    arguments: JSON.stringify({
                      command: `printf ${TOOL_MARKER}`,
                    }),
                  },
                ],
              });
            }
            if (mode === "wrong-post-tool-key") {
              const first = await send(body);
              assert.equal(first.status, 200);
              await first.json();
              // Repeat the tool-stage request instead of sending its required result.
              body = agentBody(cell, envelope.requestModel!);
            }
            const first = await send(
              body,
              mode === "wrong-cell" ? "fixture-unapproved-cell" : cell.id,
            );
            assert.ok(first.status >= 400, `${mode}: ${await first.text()}`);
            assert.equal(forwards, expectedForwards, mode);
            if (mode === "wrong-first-key" || mode === "wrong-post-tool-key")
              assert.ok(
                proxy
                  .takeRecordRefusals()
                  .includes("record-scope-not-approved"),
                "the recording gate must refuse the out-of-order native key",
              );
            if (mode === "global-stop")
              assert.equal(spend.ledger().tripped, true);
            const retry = await send(agentBody(cell, envelope.requestModel!));
            assert.ok(retry.status >= 400, `${mode}: ${await retry.text()}`);
            assert.equal(forwards, expectedForwards, mode);
            assert.equal(
              spend.ledger().calls.filter((entry) => entry.basis !== "refused")
                .length,
              expectedForwards,
              mode,
            );
            if (mode === "global-stop") {
              assert.equal(spend.ledger().calls.length, 1);
              assert.equal(spend.ledger().calls[0]!.basis, "refused");
              assert.equal(spend.ledger().calls[0]!.usd, 0);
            }
          } finally {
            await target.stop();
            await proxy.drain();
            await proxy.close();
          }
        },
        environment,
      );
      let resumed = false;
      await assert.rejects(
        withApprovedRecordScope(
          scope,
          value.slugs,
          file,
          sha(raw),
          async () => {
            resumed = true;
          },
          environment,
        ),
        /unused ledger|EEXIST/,
      );
      assert.equal(resumed, false, mode);
      assert.equal(forwards, expectedForwards, mode);
    } finally {
      await closeServer(server);
      await rm(root, { recursive: true, force: true });
    }
  }
});
