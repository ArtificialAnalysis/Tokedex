import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test } from "vitest";

import { faultAction } from "../mock/faults.ts";
import { startMockProxy } from "../mock/server.ts";
import { openRequestBudget } from "../run/request-budget.ts";
import { closeServer, listenLoopback } from "../targets/http.ts";
import {
  EXCHANGE_LEDGER_ID,
  admissionDigest,
  admissionJoin,
  admissionRecordFromGatewayEntry,
  admissionRecordFromWorkerLine,
  admittedReplayFallback,
  createExchangeLedger,
  reachedProvider,
  readAdmissionLog,
  readProviderExchanges,
  workerAdmissionSink,
  type AdmissionRecord,
  type SentRequest,
} from "../run/model-group-admissions.ts";
import {
  modelGroupCandidates,
  type CompiledAuthorityDocument,
} from "../targets/slug-bindings.ts";
import { fixtureValue } from "./fixture-values.ts";

// A synthetic three-member ModelGroup: the join logic reads only the ids it is given.
const REFUSING = "fixture-refusing-chat";
const PINNED = "fixture-pinned-chat";
const ADMITTING = "fixture-admitting-chat";
const FAST = [REFUSING, PINNED, ADMITTING];
const CHAT = "/v1/chat/completions";
const DIALECT = "openai.chat-completions";
const ROOT = "fixture-combined";
const DIRECT = "fixture-direct";
const CANDIDATE_AUTHORITY: CompiledAuthorityDocument = {
  deployments: FAST.map((deploymentId) => ({
    deploymentId,
    enabled: true,
    providerId: "fixture-provider",
    upstreamModelId: `${deploymentId}-upstream`,
    operations: [
      {
        operationId: "chat.completions",
        providerDialectId: DIALECT,
        effectiveBehaviorBindings: [],
      },
    ],
  })),
  deploymentGroups: FAST.map((groupId, index) => ({
    groupId,
    enabled: true,
    discovery: { listed: true },
    publicModelId: index === 0 ? DIRECT : groupId,
    clientDialectId: DIALECT,
    deploymentIds: [groupId],
    operations: [
      { operationId: "chat.completions", providerDialectId: DIALECT },
    ],
  })),
  modelGroups: [
    {
      modelGroupId: ROOT,
      enabled: true,
      discovery: { listed: true },
      publicModelId: ROOT,
      maxRequestNativeAttempts: 2,
      modelGroupStrategy: { modelGroupStrategyId: "fixture-ordered" },
      clientDialects: [
        {
          clientDialectId: DIALECT,
          candidates: FAST.map((groupId) => ({ groupId, modelId: groupId })),
        },
      ],
    },
  ],
};

/** A ModelGroup's Chat candidates, read from the authority apart from modelGroupCandidates. */
function declaredCandidates(
  authority: CompiledAuthorityDocument,
  root: string,
) {
  const declared = fixtureValue(
    fixtureValue(
      authority.modelGroups?.find((group) => group.publicModelId === root),
    ).clientDialects.find(
      (dialect) => dialect.clientDialectId === "openai.chat-completions",
    ),
  ).candidates;
  assert.ok(declared.length > 0, `${root} declares no Chat candidates`);
  return declared.map(({ groupId }) => ({
    groupId,
    // Twin deployments of one model name it once.
    upstreamModelIds: [
      ...new Set(
        fixtureValue(
          authority.deploymentGroups.find((group) => group.groupId === groupId),
        ).deploymentIds.flatMap((id) => {
          const deployment = fixtureValue(
            authority.deployments.find((entry) => entry.deploymentId === id),
          );
          return deployment.enabled === true
            ? [deployment.upstreamModelId]
            : [];
        }),
      ),
    ],
  }));
}

const digestOf = (body: string, policy: string | undefined, path = CHAT) =>
  admissionDigest("POST", path, policy, [Buffer.from(body)]);

function sent(
  body: string,
  { policy = "strict", path = CHAT, status = 200, reachedProvider } = {} as {
    policy?: string;
    path?: string;
    status?: number;
    reachedProvider?: boolean;
  },
): SentRequest {
  return {
    method: "POST",
    path,
    digest: digestOf(body, policy, path),
    status,
    ...(reachedProvider === undefined ? {} : { reachedProvider }),
  };
}

/** A gateway's record of `body`: the refusing member as `first`, the others admitted. */
function logged(
  body: string,
  first: "refused" | "admitted",
  policy = "strict",
): AdmissionRecord {
  return {
    requestDigest: digestOf(body, policy),
    admissions: [
      first === "refused"
        ? { groupId: REFUSING, admitted: false, code: "fidelity_unsupported" }
        : { groupId: REFUSING, admitted: true },
      { groupId: PINNED, admitted: true },
      { groupId: ADMITTING, admitted: true },
    ],
  };
}

const TURN_ONE = '{"model":"aa/fast","turn":1}';

const errorOf = (join: ReturnType<typeof admissionJoin>) =>
  join.outcome === "error" ? join.error : "";
const TURN_TWO = '{\n  "model": "aa/fast",\n  "turn": 2\n}';

test("the proxy's admission digest is the one both gateway variants log for the shared vector", () => {
  // The self-host gateway's and the Worker's tests pin these same digests.
  const body =
    '{\n  "model": "aa/fast",\n  "messages": [{ "role": "user", "content": "Weather?" }],\n  "tools": [{ "type": "function", "function": { "name": "weather", "parameters": { "type": "object", "properties": {} } } }]\n}';
  assert.equal(
    digestOf(body, "strict"),
    "93f27f90e15ff401c151fe88a99ccb719a6dc6f770a0d84097036b90be8a98bc",
  );
  assert.equal(
    digestOf(body, " best_effort "),
    "08ea6d9fcb890a536ec4e3ebbd5c68f3d23a987c809b89e60c22745f37228432",
  );
  assert.equal(
    digestOf(body, undefined),
    "7c34f6668fa6e0cc0da96c4117d5524e8aa2a735cd29a80b7ab3450e4fc67c16",
  );
  // A query string is not part of the path the gateway variants read.
  assert.equal(
    digestOf(body, "strict", `${CHAT}?trace=1`),
    digestOf(body, "strict"),
  );
});

const joined = (requests: number, unadmitted: string[]) => ({
  outcome: "joined",
  requests,
  unadmitted,
});

test("a member no request admitted drops out of its predicted fallbacks", () => {
  const join = admissionJoin(
    FAST,
    [sent(TURN_ONE), sent(TURN_TWO)],
    [logged(TURN_ONE, "refused"), logged(TURN_TWO, "refused")],
  );
  assert.deepEqual(join, joined(2, [REFUSING]));
  assert.equal(join.outcome, "joined");
  const authority = CANDIDATE_AUTHORITY;
  const candidates = fixtureValue(
    modelGroupCandidates(authority, ROOT, "chat-completions"),
  );
  assert.deepEqual(candidates, declaredCandidates(authority, ROOT));
  assert.ok(candidates.length >= 2);
  // The first candidate is the one no request admitted.
  const record = (candidate: (typeof candidates)[number]) => ({
    fixture: "openai/chat-completions/agent-tool",
    requested_model: fixtureValue(candidate.upstreamModelIds[0]),
    served_model: "fixture-served-model",
  });
  const refused = record(fixtureValue(candidates[0]));
  const admitted = record(fixtureValue(candidates.at(-1)));
  assert.deepEqual(
    admittedReplayFallback(
      [refused, admitted],
      candidates,
      new Set([fixtureValue(candidates[0]).groupId]),
    ),
    [admitted],
    "an admitted member's missing recording still counts",
  );
});

test("a served request with no admission record is a named error, never a subtraction", () => {
  assert.deepEqual(
    admissionJoin(
      FAST,
      [sent(TURN_ONE), sent(TURN_TWO, { status: 502 })],
      [logged(TURN_ONE, "refused")],
    ),
    {
      outcome: "error",
      requests: 2,
      error: `1 of the 2 requests the cell sent that could reach ModelGroup admission have no admission record: POST ${CHAT} (502, digest ${digestOf(TURN_TWO, "strict").slice(0, 12)})`,
    },
  );
  // The same body sent twice needs two records.
  assert.match(
    errorOf(
      admissionJoin(
        FAST,
        [sent(TURN_ONE), sent(TURN_ONE)],
        [logged(TURN_ONE, "refused")],
      ),
    ),
    /^1 of the 2 requests/u,
  );
  // A cell that sent nothing has nothing to join.
  assert.deepEqual(admissionJoin(FAST, [], []), {
    outcome: "no_evidence",
    requests: 0,
  });
});

test("a record of the same body under another policy never stands in for the cell's own", () => {
  // Cells that differ only in policy can send identical bodies.
  assert.notEqual(
    digestOf(TURN_ONE, "strict"),
    digestOf(TURN_ONE, "best_effort"),
  );
  const bestEffort = logged(TURN_ONE, "admitted", "best_effort");
  assert.match(
    errorOf(admissionJoin(FAST, [sent(TURN_ONE)], [bestEffort])),
    /no admission record/u,
  );
  const both = [bestEffort, logged(TURN_ONE, "refused")];
  assert.deepEqual(
    admissionJoin(FAST, [sent(TURN_ONE)], both),
    joined(1, [REFUSING]),
  );
  assert.deepEqual(
    admissionJoin(FAST, [sent(TURN_ONE, { policy: "best_effort" })], both),
    joined(1, []),
  );
});

test("a 4xx answer with no record that reached no provider was refused before admission and leaves the join; a token count never reaches admission", () => {
  const refusedTurn = [logged(TURN_ONE, "refused")];
  const decodeRefusal = sent('{"model":"aa/fast","turn":0}', {
    status: 400,
    reachedProvider: false,
  });
  assert.deepEqual(
    admissionJoin(FAST, [decodeRefusal, sent(TURN_ONE)], refusedTurn),
    { ...joined(1, [REFUSING]), refusedBeforeAdmission: 1 },
  );
  // A provider's 4xx went through admission, so its missing record is an
  // error; so is a 4xx the double's log cannot place.
  for (const reachedProvider of [true, undefined]) {
    assert.match(
      errorOf(
        admissionJoin(
          FAST,
          [sent(TURN_TWO, { status: 400, reachedProvider }), sent(TURN_ONE)],
          refusedTurn,
        ),
      ),
      /^1 of the 2 requests .* \(400, digest/u,
    );
  }
  // With no recorded request left there is no evidence, and every member
  // stays.
  assert.deepEqual(admissionJoin(FAST, [decodeRefusal], refusedTurn), {
    outcome: "no_evidence",
    requests: 1,
  });
  const cell = [
    sent('{"model":"aa/fast","count":1}', {
      path: "/v1/messages/count_tokens",
    }),
    sent(TURN_ONE),
    { method: "GET", path: "/v1/models", digest: digestOf("", "strict") },
  ];
  assert.deepEqual(
    admissionJoin(FAST, cell, refusedTurn),
    joined(1, [REFUSING]),
  );
  // A 4xx with a record is an admission refusal, and it counts.
  assert.deepEqual(
    admissionJoin(
      FAST,
      [sent(TURN_TWO, { status: 422 }), sent(TURN_ONE)],
      [logged(TURN_TWO, "admitted"), logged(TURN_ONE, "refused")],
    ),
    joined(2, []),
  );
});

test("a provider's 4xx a gateway relays with no deployment header counts as served; one the gateway gives itself does not", async () => {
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
  // A gateway that refuses one body itself and relays the provider's answer to
  // any other: status and body only, as a gateway relays a provider
  // error.
  const gateway = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => {
      void (async () => {
        if (body.includes("refused-by-gateway")) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end('{"error":{"code":"unsupported"}}');
          return;
        }
        const answer = await fetch(`${double.origin}/v1/responses`, {
          method: "POST",
          headers: { authorization: "Bearer local-provider-stub" },
          body: JSON.stringify({ model: "fixture-chat-model", input: "hi" }),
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
  const budget = await openRequestBudget(origin, 10);
  onTestFinished(budget.close);
  for (const body of [TURN_TWO, '{"model":"aa/fast","refused-by-gateway":1}']) {
    const answer = await fetch(`${budget.baseUrl}${CHAT}`, {
      method: "POST",
      headers: { "x-tokedex-fidelity-policy": "strict" },
      body,
    });
    assert.equal(answer.status, 400);
    assert.equal(answer.headers.get("x-tokedex-deployment"), null);
    await answer.text();
  }
  const ledger = await readProviderExchanges(double.origin);
  assert.deepEqual(
    ledger?.map(({ model }) => model),
    ["fixture-chat-model"],
  );
  const candidateModels = new Set(["fixture-chat-model"]);
  const sentRequests = budget.sent().map((request) => ({
    ...request,
    reachedProvider: reachedProvider(request, ledger, candidateModels),
  }));
  assert.deepEqual(
    sentRequests.map(({ reachedProvider }) => reachedProvider),
    [true, false],
  );
  // Another candidate set never claims the exchange.
  assert.equal(
    reachedProvider(sentRequests[0]!, ledger, new Set(["fixture-other-model"])),
    false,
  );
  // Without the log the answer is unknown.
  assert.equal(
    reachedProvider(sentRequests[0]!, undefined, candidateModels),
    undefined,
  );
  assert.match(
    errorOf(admissionJoin(FAST, sentRequests, [])),
    /^1 of the 2 requests .* \(400, digest/u,
  );
  assert.deepEqual(admissionJoin(FAST, sentRequests.slice(1), []), {
    outcome: "no_evidence",
    requests: 1,
  });
});

test("only closed fields of a gateway's admission line reach the log", async () => {
  const digest = digestOf(TURN_ONE, "strict");
  const line = `\u001b[2m${JSON.stringify({
    aa_model_group_admissions: 1,
    request_digest: digest,
    admissions: [
      { group_id: REFUSING, admitted: false, code: "fidelity_unsupported" },
      { group_id: PINNED, admitted: true },
    ],
  })}\u001b[22m`;
  assert.deepEqual(admissionRecordFromWorkerLine(line), {
    requestDigest: digest,
    admissions: [
      { groupId: REFUSING, admitted: false, code: "fidelity_unsupported" },
      { groupId: PINNED, admitted: true },
    ],
  });
  for (const rejected of [
    { code: "Tools on this model require effort none" },
    { admitted: "false" },
    { group_id: "../etc" },
  ]) {
    assert.equal(
      admissionRecordFromWorkerLine(
        JSON.stringify({
          aa_model_group_admissions: 1,
          request_digest: digest,
          admissions: [
            {
              group_id: REFUSING,
              admitted: false,
              code: "refused",
              ...rejected,
            },
          ],
        }),
      ),
      undefined,
      JSON.stringify(rejected),
    );
  }
  // Public reasons are closed codes too.
  assert.deepEqual(
    admissionRecordFromGatewayEntry({
      requestDigest: digest,
      modelGroupAdmissions: [
        {
          groupId: PINNED,
          admitted: false,
          code: "reasoning-summary-unadmitted",
        },
      ],
    })?.admissions,
    [
      {
        groupId: PINNED,
        admitted: false,
        code: "reasoning-summary-unadmitted",
      },
    ],
  );
  assert.equal(
    admissionRecordFromWorkerLine('{"aa":1,"slug":"aa/fast"}'),
    undefined,
  );
  assert.deepEqual(
    admissionRecordFromGatewayEntry({
      id: "request-1",
      status: 200,
      requestDigest: digest,
      modelGroupAdmissions: [{ groupId: PINNED, admitted: true }],
    }),
    {
      requestDigest: digest,
      admissions: [{ groupId: PINNED, admitted: true }],
    },
  );
  assert.equal(
    admissionRecordFromGatewayEntry({ id: "request-2", status: 200 }),
    undefined,
  );

  const directory = await mkdtemp(join(tmpdir(), "aa-router-admissions-"));
  try {
    const path = join(directory, "admissions.jsonl");
    const sink = workerAdmissionSink(path);
    // A line split across chunks is joined before it is read.
    sink(`[wrangler:info] POST /v1/chat/completions 200\n${line.slice(0, 40)}`);
    sink(`${line.slice(40)}\nunrelated output\n`);
    assert.deepEqual(await readAdmissionLog(path), [
      admissionRecordFromWorkerLine(line),
    ]);
    assert.doesNotMatch(
      await readFile(path, "utf8"),
      /wrangler|unrelated|group_id/u,
    );
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
