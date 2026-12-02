import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test } from "vitest";

import { buildMatrix, cellKey } from "../matrix/cells.ts";
import { faultAction } from "../mock/faults.ts";
import { startMockProxy } from "../mock/server.ts";
import {
  EXCHANGE_LEDGER_ENV,
  EXCHANGE_LEDGER_ID,
  admissionDigest,
  createExchangeLedger,
} from "../run/model-group-admissions.ts";
import { openRequestBudget } from "../run/request-budget.ts";
import { EndpointIntegrationRun } from "../run/run.ts";
import { compiledAddress } from "../run/target.ts";
import { TARGET_CAPABILITIES } from "../targets/capabilities.ts";
import { closeServer, listenLoopback } from "../targets/http.ts";
import {
  type SlugBinding,
  compiledRoute,
  readCompiledAuthority,
} from "../targets/slug-bindings.ts";
import { fixtureValue } from "./fixture-values.ts";

const FALLBACK = Object.freeze([
  Object.freeze({
    fixture: "anthropic/messages/agent-tool",
    requested_model: "fixture-stand-in-model",
    served_model: "fixture-served-model",
  }),
]);

const AUTHORITY = await readCompiledAuthority();
const MATRIX = await buildMatrix();
const copilotChatToolCell = (slug: string) =>
  MATRIX.find(
    (candidate) =>
      candidate.id ===
      cellKey({
        scenario: "agent-tool-turn",
        client: "copilot-cli",
        protocol: "chat-completions",
        slug,
        fidelity: "strict",
      }),
  );
// A ModelGroup's Chat members as it declares them, each with the public id of
// its own Group and every upstream model its enabled deployments serve.
const chatMembers = (
  modelGroup: NonNullable<typeof AUTHORITY.modelGroups>[number],
) =>
  (
    modelGroup.clientDialects.find(
      (dialect) => dialect.clientDialectId === "openai.chat-completions",
    )?.candidates ?? []
  ).map(({ groupId }) => {
    const group = fixtureValue(
      AUTHORITY.deploymentGroups.find((entry) => entry.groupId === groupId),
    );
    const models = new Set(
      group.deploymentIds.flatMap((id) => {
        const deployment = fixtureValue(
          AUTHORITY.deployments.find((entry) => entry.deploymentId === id),
        );
        return deployment.enabled ? [deployment.upstreamModelId] : [];
      }),
    );
    return {
      groupId,
      publicModelId: group.publicModelId,
      models,
      model: fixtureValue([...models][0]),
    };
  });
type Member = ReturnType<typeof chatMembers>[number];
// The refusing member must reach models no other member reaches, so its
// fallbacks are the ones a refusal drops; the other member serves one model,
// so its own route holds exactly that model, and its public id must address
// its own Group on Chat: the one enabled, listed, addressable Chat Group
// with that id.
const refusable = (members: readonly Member[]) =>
  members.find((member) =>
    members.every(
      (other) =>
        other === member ||
        [...member.models].every((model) => !other.models.has(model)),
    ),
  );
const ownChatRoute = (member: Member) => {
  const addressed = AUTHORITY.deploymentGroups.filter(
    (group) =>
      group.enabled === true &&
      group.discovery?.listed === true &&
      group.addressable !== false &&
      group.clientDialectId === "openai.chat-completions" &&
      group.publicModelId === member.publicModelId,
  );
  return addressed.length === 1 && addressed[0]!.groupId === member.groupId;
};
const otherOf = (members: readonly Member[], refused: Member | undefined) =>
  members.find(
    (member) =>
      member !== refused && member.models.size === 1 && ownChatRoute(member),
  );
// The first ModelGroup with such members whose Copilot Chat tool turn the
// matrix keeps.
const MODEL_GROUP = fixtureValue(
  (AUTHORITY.modelGroups ?? []).find((modelGroup) => {
    const members = chatMembers(modelGroup);
    return (
      copilotChatToolCell(modelGroup.publicModelId) !== undefined &&
      otherOf(members, refusable(members)) !== undefined
    );
  }),
);
const SLUG = MODEL_GROUP.publicModelId;
const MEMBERS = chatMembers(MODEL_GROUP);
const REFUSED = refusable(MEMBERS);
assert.ok(REFUSED);
const OTHER = otherOf(MEMBERS, REFUSED);
assert.ok(OTHER);
const fallbackOf = (member: typeof REFUSED) => ({
  fixture: "openai/chat-completions/agent-tool",
  requested_model: member.model,
  served_model: "fixture-served-model",
});

// The attempt row keeps the cell's slug beside the compiled model the
// client actually sent, and a replay fallback turns a pass red. Only client
// version discovery is bypassed: the client is a deterministic fixture that
// records the model it was given.
test("a compiled binding sends its request model and says so in the row", async () => {
  const target = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, {
        "content-type": "application/json",
        "x-tokedex-provider": "synthetic-provider",
        "x-tokedex-model": "synthetic-model",
        "x-tokedex-deployment": "synthetic-deployment",
        "x-tokedex-fidelity-policy": "strict",
      });
      response.end(
        JSON.stringify({
          content: [{ type: "text", text: "AA_MATRIX_ONE_SHOT_419" }],
        }),
      );
    });
  });
  const origin = await listenLoopback(target);
  onTestFinished(() => closeServer(target));
  const root = await mkdtemp(join(tmpdir(), "aa-compiled-binding-"));
  const standIn = fixtureValue(
    MATRIX.find(
      (candidate) =>
        candidate.client === "claude-cli" &&
        candidate.scenario === "agent-tool-turn" &&
        candidate.protocol === "messages" &&
        candidate.fidelity === "strict",
    ),
  );
  // Unit-only binding coverage does not depend on the runtime representatives.
  const UNBOUND = "aa/synthetic-unbound";
  const unbound = {
    ...standIn,
    slug: UNBOUND,
    id: `unit-only::${cellKey({ ...standIn, slug: UNBOUND })}`,
  };
  const temporaryRoot = join(root, "temporary");
  await mkdir(temporaryRoot, { recursive: true });
  const modelLog = join(root, "model.txt");
  const client = join(root, "claude.mjs");
  await writeFile(
    client,
    `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(modelLog)}, args[args.indexOf("--model") + 1]);
await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {method:"POST",body:"{}"}).then(response => response.text());
const emit = (event) => console.log(JSON.stringify(event));
emit({type:"assistant", message:{content:[{type:"tool_use",name:"Bash",input:{command:"printf AA_MATRIX_TOOL_731"}}]}});
emit({type:"user", message:{content:[{type:"tool_result",content:"AA_MATRIX_TOOL_731"}]}});
emit({type:"assistant", message:{content:[{type:"text",text:"AA_MATRIX_TOOL_731: 97 is prime"}]}});
emit({type:"result", is_error:false});
`,
  );
  await chmod(client, 0o700);
  const run = new EndpointIntegrationRun({
    continuationCustody: "embedded",
    continuationHttpBoundary: "authenticated-entrypoint",
    apiKey: "synthetic-unused-key",
    bindings: new Map([
      [
        standIn.slug,
        {
          slug: standIn.slug,
          kind: "stand-in",
          requestModel: "fixture-stand-in-model",
        },
      ],
      [
        UNBOUND,
        {
          slug: UNBOUND,
          kind: "unbound",
          reason: `${UNBOUND} has no compiled group and no compiled stand-in`,
        },
      ],
    ]),
    replayExposure: new Map([[standIn.id, FALLBACK]]),
    slugSource: "stand-in",
    context: {
      apiKey: "synthetic-unused-key",
      baseUrl: origin,
      claudeBin: client,
      codexBin: "codex",
      contextWindow: 64_000,
      copilotBin: "copilot",
      requestHeaders: { authorization: "Bearer synthetic-unused-key" },
      stirrupPython: "python",
      temporaryRoot,
    },
    environment: {},
    harnessCommit: "a".repeat(40),
    preflight: {
      availableAddresses: new Set([compiledAddress(standIn.slug, "messages")]),
      availableSlugs: new Set(),
      checks: [],
      contextWindows: new Map(),
      errors: [],
      providerScopes: new Map(),
      raw: { models: { headers: {}, responseText: "{}", status: 200 } },
    },
    runDirectory: root,
    runId: "compiled-binding",
    target: {
      baseUrl: origin,
      capabilities: TARGET_CAPABILITIES["gateway-compiled"],
      kind: "router",
      label: "compiled binding fixture",
      loopback: true,
      protocol: "router",
      source: "configured",
      gatewayVariant: "gateway-compiled",
    },
    temporaryRoot,
  });
  run.clientChecks.set("claude-cli", Promise.resolve({}));
  try {
    const executed = await run.execute(standIn);
    assert.equal(executed.blocked, false);
    assert.equal(await readFile(modelLog, "utf8"), "fixture-stand-in-model");
    const blocked = await run.execute(unbound);
    assert.equal(blocked.blocked, true);
    const rows = (await readFile(join(root, "attempts.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const executedRow = rows.find((row) => row.cell_id === standIn.id);
    assert.equal(executedRow.slug, standIn.slug);
    assert.equal(executedRow.request_model, "fixture-stand-in-model");
    assert.equal(executedRow.slug_binding, "stand-in");
    assert.equal(executedRow.target_runtime, "compiled");
    assert.equal(executedRow.classification, "pass");
    assert.equal(executedRow.evidence_level, "semantic_only");
    assert.equal(
      executedRow.serving_routes[0].deployment,
      "synthetic-deployment",
    );
    assert.equal(
      executedRow.proxy_answers[0].route.deployment,
      "synthetic-deployment",
    );
    assert.deepEqual(executedRow.replay_fallback, FALLBACK);
    assert.equal(executedRow.outcome, "replay_fallback");
    assert.equal(executedRow.green, false);
    run.replayExposure = new Map();
    await run.execute(standIn);
    const lastRow = async () =>
      JSON.parse(
        (await readFile(join(root, "attempts.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .at(-1)!,
      );
    assert.equal((await lastRow()).outcome, "semantic_pass_reduced_evidence");
    const headerAware = {
      ...standIn,
      client: "curl" as const,
      scenario: "non-agent-one-shot" as const,
      id: `unit-header-aware::${standIn.id}`,
    };
    run.clientChecks.set("curl", Promise.resolve({}));
    await run.execute(headerAware);
    const headerAwareRow = await lastRow();
    assert.equal(headerAwareRow.classification, "pass");
    assert.equal(headerAwareRow.evidence_level, "response_headers");
    assert.equal(headerAwareRow.outcome, "semantic_pass");
    const blockedRow = rows.find((row) => row.cell_id === unbound.id);
    assert.equal(blockedRow.slug, UNBOUND);
    assert.equal(blockedRow.slug_binding, "unbound");
    assert.equal(blockedRow.request_model, undefined);
    assert.equal(blockedRow.outcome, "expected_target_limitation");
    assert.equal(
      blockedRow.reason,
      `${UNBOUND} has no compiled group and no compiled stand-in`,
    );
    // A stand-in's actual bound dialect, not the matrix slug or another
    // dialect of the same model, decides whether compaction is advertised.
    const toolsBinding = {
      behaviorContractId: "synthetic.tools",
      parameterBindings: [],
    };
    run.authority = {
      behaviorContractDefinitions: [
        {
          behaviorContractId: toolsBinding.behaviorContractId,
          capabilityId: "tools.function-roundtrip",
        },
      ],
      deploymentGroups: ["anthropic.messages", "openai.chat-completions"].map(
        (dialect, index) => ({
          groupId: `synthetic-${index}`,
          enabled: true,
          discovery: { listed: true },
          publicModelId: "fixture-stand-in-model",
          clientDialectId: dialect,
          deploymentIds: [`synthetic-${index}`],
          capabilities: ["tools.function-roundtrip"],
          operation: {
            operationId: "chat.completions",
            providerDialectId: dialect,
            clientDialectId: dialect,
            effectiveBehaviorBindings: [toolsBinding],
          },
        }),
      ),
      deployments: [
        {
          deploymentId: "synthetic-0",
          enabled: true,
          providerId: "anthropic",
          upstreamModelId: "synthetic-upstream",
          operations: [
            {
              operationId: "chat.completions",
              effectiveBehaviorBindings: [toolsBinding],
            },
          ],
        },
        {
          deploymentId: "synthetic-1",
          enabled: true,
          providerId: "openai",
          upstreamModelId: "synthetic-upstream-chat",
          limits: { contextWindowTokens: 64_000 },
          operations: [
            {
              operationId: "chat.completions",
              effectiveBehaviorBindings: [toolsBinding],
            },
          ],
        },
      ],
    };
    const compaction = {
      ...standIn,
      scenario: "agent-native-compaction",
      id: `unit-compaction::${standIn.id}`,
    };
    const assertBlocked = async (expected: boolean) => {
      const result = await run.execute(compaction);
      assert.equal(result.blocked, true);
      const row = JSON.parse(
        (await readFile(join(root, "attempts.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .at(-1)!,
      );
      assert.equal(row.green, expected);
      assert.equal(row.outcome === "expected_target_limitation", expected);
      assert.equal(row.gateway_attempted, false);
      assert.equal(row.provider_dispatched, false);
      assert.equal(row.request_model, "fixture-stand-in-model");
      assert.equal(row.classification, "gateway_model_discovery_failure");
    };
    run.clientChecks.clear();
    // No client prerequisite or provider is touched for an unsupported cell.
    await rm(modelLog);
    await assertBlocked(true);
    await assert.rejects(readFile(modelLog), { code: "ENOENT" });
    assert.equal(run.clientChecks.size, 0);
    // A known window missing from validated discovery is still red.
    run.authority.deployments[0]!.limits = { contextWindowTokens: 64_000 };
    await assertBlocked(false);
    // Neither an unrelated slug nor another dialect's absent window exempts it.
    delete run.authority.deployments[1]!.limits;
    await assertBlocked(false);
    const groups = run.authority.deploymentGroups;
    run.authority.deploymentGroups = [];
    await assertBlocked(false);
    run.authority.deploymentGroups = groups;
    run.authority.deployments[0]!.limits = undefined;
    run.clientChecks.set("claude-cli", Promise.resolve({}));
    assert.equal((await run.execute(standIn)).blocked, false);
    assert.equal(await readFile(modelLog, "utf8"), "fixture-stand-in-model");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// The refusing member refuses both turns the client sends and the others
// admit them, so a replay could never have served its missing recording; the
// row keeps only the other member's. The client is a fixture that sends two
// requests through the cell's budget proxy, as the gateway logs are
// pre-written: what is under test is the suite's join, not a gateway.
test("a ModelGroup cell's row drops the fallbacks only a member refusing every request could reach, and names it", async () => {
  const root = await mkdtemp(join(tmpdir(), "aa-compiled-admissions-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  const target = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(500, { "content-type": "application/json" });
      response.end('{"error":{"message":"stub"}}');
    });
  });
  const origin = await listenLoopback(target);
  onTestFinished(() => closeServer(target));
  const cell = fixtureValue(copilotChatToolCell(SLUG));
  const turns = [
    JSON.stringify({ model: SLUG, turn: 1 }),
    JSON.stringify({ model: SLUG, turn: 2 }, null, 2),
  ];
  const client = join(root, "copilot.mjs");
  await writeFile(
    client,
    `#!/usr/bin/env node
const [name, value] = process.env.COPILOT_PROVIDER_HEADERS.split(":");
for (const body of ${JSON.stringify(turns)}) {
  await fetch(process.env.COPILOT_PROVIDER_BASE_URL + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", [name.trim()]: value.trim() },
    body,
  }).then((response) => response.text());
}
process.exit(1);
`,
  );
  await chmod(client, 0o700);
  const admissionLogPath = join(root, "admissions.jsonl");
  const record = (body: string) =>
    `${JSON.stringify({
      requestDigest: admissionDigest("POST", "/v1/chat/completions", "strict", [
        Buffer.from(body),
      ]),
      admissions: MEMBERS.map(({ groupId }) =>
        groupId === REFUSED.groupId
          ? { groupId, admitted: false, code: "fidelity_unsupported" }
          : { groupId, admitted: true },
      ),
    })}\n`;
  const refusedFallback = fallbackOf(REFUSED);
  const otherFallback = fallbackOf(OTHER);
  const temporaryRoot = join(root, "temporary");
  await mkdir(temporaryRoot, { recursive: true });
  const run = new EndpointIntegrationRun({
    continuationCustody: "embedded",
    continuationHttpBoundary: "authenticated-entrypoint",
    apiKey: "synthetic-unused-key",
    authority: AUTHORITY,
    admissionLogPath,
    bindings: new Map([
      [SLUG, { slug: SLUG, kind: "sealed", requestModel: SLUG }],
    ]),
    replayExposure: new Map([[cell.id, [refusedFallback, otherFallback]]]),
    context: {
      apiKey: "synthetic-unused-key",
      baseUrl: origin,
      claudeBin: "claude",
      codexBin: "codex",
      contextWindow: 64_000,
      copilotBin: client,
      requestHeaders: { authorization: "Bearer synthetic-unused-key" },
      stirrupPython: "python",
      temporaryRoot,
    },
    environment: {},
    harnessCommit: "a".repeat(40),
    preflight: {
      availableAddresses: new Set([compiledAddress(SLUG, "chat-completions")]),
      availableSlugs: new Set(),
      checks: [],
      contextWindows: new Map(),
      errors: [],
      providerScopes: new Map(),
      raw: { models: { headers: {}, responseText: "{}", status: 200 } },
    },
    runDirectory: root,
    runId: "compiled-admissions",
    target: {
      baseUrl: origin,
      capabilities: TARGET_CAPABILITIES["gateway-compiled"],
      kind: "router",
      label: "compiled admissions fixture",
      loopback: true,
      protocol: "router",
      source: "configured",
      gatewayVariant: "gateway-compiled",
    },
    temporaryRoot,
  });
  run.clientChecks.set("copilot-cli", Promise.resolve({}));
  const rowOf = async () => {
    await run.execute(cell);
    const rows = (await readFile(join(root, "attempts.jsonl"), "utf8"))
      .trim()
      .split("\n");
    return JSON.parse(rows.at(-1)!);
  };
  // Only the first turn's record is in: the join names what is missing and
  // the prediction stands.
  await writeFile(admissionLogPath, record(turns[0]!));
  const unjoined = await rowOf();
  assert.deepEqual(unjoined.replay_fallback, [refusedFallback, otherFallback]);
  assert.deepEqual(unjoined.model_group_admission_join, {
    outcome: "error",
    requests: 2,
    error: `1 of the 2 requests the cell sent that could reach ModelGroup admission have no admission record: POST /v1/chat/completions (500, digest ${admissionDigest("POST", "/v1/chat/completions", "strict", [Buffer.from(turns[1]!)]).slice(0, 12)})`,
  });
  await writeFile(admissionLogPath, turns.map(record).join(""));
  const row = await rowOf();
  assert.equal(row.client_requests, 2);
  assert.deepEqual(row.replay_fallback, [otherFallback]);
  assert.deepEqual(row.model_group_admission_join, {
    outcome: "joined",
    requests: 2,
    unadmitted_members: [REFUSED.groupId],
  });
});

// The join places a 4xx by whether the double saw an exchange for one of the
// cell's candidate models while it was in flight. Another cell reaching the
// other member at that moment would read as this cell's own, and its missing
// record as an error; the joined cell's exclusive hold keeps that cell waiting.
test("a joined ModelGroup cell holds its members' models alone, so another cell's exchange never falls in its window", async () => {
  const root = await mkdtemp(join(tmpdir(), "aa-compiled-model-hold-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  const exchanges = createExchangeLedger();
  const double = await startMockProxy({
    mode: "replay",
    fixtures: {},
    intercept: (request) => {
      exchanges.record(request);
      return faultAction("refusal", request.provider);
    },
    ledger: (id) =>
      id === EXCHANGE_LEDGER_ID ? exchanges.entries() : undefined,
  });
  onTestFinished(double.close);
  const admitted = JSON.stringify({ model: SLUG, turn: 1 });
  const refused = JSON.stringify({ model: SLUG, "refused-by-gateway": 1 });
  let refusalStarted: () => void = () => {};
  const refusing = new Promise<void>((resolve) => (refusalStarted = resolve));
  // The gateway answers the admitted turn and refuses the other itself, after
  // giving any exchange already on its way time to reach the double. Any
  // other body it relays to the double as the other member.
  const gateway = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => {
      void (async () => {
        if (body === admitted) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end("{}");
          return;
        }
        if (body === refused) {
          const before = exchanges.entries().length;
          refusalStarted();
          for (
            let waited = 0;
            waited < 300 && exchanges.entries().length === before;
            waited += 10
          ) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          response.writeHead(400, { "content-type": "application/json" });
          response.end('{"error":{"code":"unsupported"}}');
          return;
        }
        const answer = await fetch(`${double.origin}/v1/chat/completions`, {
          method: "POST",
          headers: { authorization: "Bearer local-provider-stub" },
          body: JSON.stringify({ model: OTHER.model, messages: [] }),
        });
        response.writeHead(answer.status, {
          "content-type": "application/json",
        });
        response.end(await answer.text());
      })();
    });
  });
  const origin = await listenLoopback(gateway);
  onTestFinished(() => closeServer(gateway));
  const joined = fixtureValue(copilotChatToolCell(SLUG));
  // Another cell of the same shape, bound to the other member's own Group.
  const other = fixtureValue(
    MATRIX.find(
      (candidate) =>
        candidate.slug !== SLUG &&
        candidate.id === cellKey({ ...joined, slug: candidate.slug }),
    ),
  );
  const authority = AUTHORITY;
  const bindings: Record<"joined" | "other", SlugBinding> = {
    joined: { slug: SLUG, kind: "sealed", requestModel: SLUG },
    other: {
      slug: other.slug,
      kind: "stand-in",
      requestModel: OTHER.publicModelId,
    },
  };
  const admissionLogPath = join(root, "admissions.jsonl");
  await writeFile(
    admissionLogPath,
    `${JSON.stringify({
      requestDigest: admissionDigest("POST", "/v1/chat/completions", "strict", [
        Buffer.from(admitted),
      ]),
      admissions: MEMBERS.map(({ groupId }) => ({
        groupId,
        admitted: groupId !== REFUSED.groupId,
      })),
    })}\n`,
  );
  const temporaryRoot = join(root, "temporary");
  await mkdir(temporaryRoot, { recursive: true });
  const run = new EndpointIntegrationRun({
    continuationCustody: "embedded",
    continuationHttpBoundary: "authenticated-entrypoint",
    apiKey: "synthetic-unused-key",
    authority,
    admissionLogPath,
    bindings: new Map([
      [SLUG, bindings.joined],
      [other.slug, bindings.other],
    ]),
    replayExposure: new Map([[joined.id, [fallbackOf(REFUSED)]]]),
    context: {
      apiKey: "synthetic-unused-key",
      baseUrl: origin,
      claudeBin: "claude",
      codexBin: "codex",
      contextWindow: 64_000,
      copilotBin: "copilot",
      requestHeaders: { authorization: "Bearer synthetic-unused-key" },
      stirrupPython: "python",
      temporaryRoot,
    },
    environment: {
      AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY: "mocked-replay-v1",
      [EXCHANGE_LEDGER_ENV]: double.origin,
    },
    harnessCommit: "a".repeat(40),
    preflight: {
      availableAddresses: new Set(),
      availableSlugs: new Set(),
      checks: [],
      contextWindows: new Map(),
      errors: [],
      providerScopes: new Map(),
      raw: { models: { headers: {}, responseText: "{}", status: 200 } },
    },
    runDirectory: root,
    runId: "compiled-model-hold",
    target: {
      baseUrl: origin,
      capabilities: TARGET_CAPABILITIES["gateway-compiled"],
      kind: "router",
      label: "compiled model hold fixture",
      loopback: true,
      protocol: "router",
      source: "configured",
      gatewayVariant: "gateway-compiled",
    },
    temporaryRoot,
  });
  const joinedHold = run.modelHold(
    joined,
    bindings.joined,
    compiledRoute(authority, SLUG, joined.protocol),
  );
  const otherHold = run.modelHold(
    other,
    bindings.other,
    compiledRoute(authority, OTHER.publicModelId, other.protocol),
  );
  const post = (baseUrl: string, body: string) =>
    fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "x-tokedex-fidelity-policy": "strict" },
      body,
    }).then((answer) => answer.text());
  const budget = await openRequestBudget(origin, 10);
  onTestFinished(budget.close);
  const otherBudget = await openRequestBudget(origin, 10);
  onTestFinished(otherBudget.close);
  await Promise.all([
    run.scheduler.run(
      [],
      async () => {
        await post(budget.baseUrl, admitted);
        await post(budget.baseUrl, refused);
      },
      { modelHold: joinedHold },
    ),
    run.scheduler.run(
      [],
      async () => {
        await refusing;
        await post(otherBudget.baseUrl, JSON.stringify({ model: OTHER.model }));
      },
      { modelHold: otherHold },
    ),
  ]);
  assert.deepEqual(
    exchanges.entries().map(({ model }) => model),
    [OTHER.model],
  );
  const admittedFallback = await run.admittedFallback(
    joined,
    bindings.joined,
    budget,
  );
  assert.deepEqual(admittedFallback, {
    join: {
      outcome: "joined",
      requests: 1,
      unadmitted: [REFUSED.groupId],
      refusedBeforeAdmission: 1,
    },
    fallback: [],
  });
  assert.equal(joinedHold?.exclusive, true);
  assert.ok(joinedHold?.models.includes(OTHER.model));
  assert.deepEqual(otherHold, { models: [OTHER.model], exclusive: false });
});
