// Pinned Codex against a loopback Responses double: how its seed read's
// output budget decides what reaches the context, and a whole compaction cell
// on the seed that states none. Synthetic padding; nothing leaves loopback.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { asArray, isRecord } from "@tokedex/llm-replay";
import { beforeAll, test } from "vitest";

import { executeCell } from "../clients/index.ts";
import { observeExecution } from "../clients/ordinary-agent.ts";
import { clientBinaries, enforceClientPinsForRun } from "../clients/pins.ts";
import {
  CODEX_COMPACTION,
  CODEX_DECIMAL_BUDGET_PROVIDERS,
  CODEX_UNSTATED_SEED,
} from "../config/compaction.ts";
import { TOOL_MARKER } from "../config/markers.ts";
import { classifyExchange } from "../mock/classify.ts";
import { retargetedCommand } from "../mock/template.ts";
import { CODEX_PADDING_FILE, compactionPadding } from "../scenarios/prompts.ts";

type Body = Record<string, unknown>;
type Item = Record<string, unknown>;

beforeAll(() => enforceClientPinsForRun(["codex-cli"], { record: true }));

test("the UUID observer receives the executed file and output inside ordinary Codex workspace permissions", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "codex-receipt-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const home = join(root, ".codex");
  await mkdir(home);
  await mkdir(join(root, "work"));
  const witness = await observeExecution(root, "codex");
  onTestFinished(witness.close);
  const script = "import uuid; print(uuid.uuid4())";
  await writeFile(join(witness.work, "proof.py"), script);
  const { stdout } = await promisify(execFile)(
    clientBinaries().codexBin,
    [
      "sandbox",
      "-c",
      'sandbox_mode="workspace-write"',
      "--",
      "python3",
      "proof.py",
    ],
    {
      cwd: witness.work,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        CODEX_HOME: home,
        PYTHONDONTWRITEBYTECODE: "1",
        PYTHONPATH: witness.directory,
      },
    },
  );
  assert.deepEqual(await witness.read(), [
    stdout.trim(),
    createHash("sha256").update(script).digest("hex"),
  ]);
});

const sse = (events: readonly Item[]) =>
  events
    .map(
      (event) =>
        `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`,
    )
    .join("");

/** One streamed Responses answer, with the double's usage: a token per four characters. */
function answer(
  response: ServerResponse,
  id: string,
  output: readonly Item[],
  requestChars: number,
) {
  const input = Math.max(1, Math.ceil(requestChars / 4));
  const usage = {
    input_tokens: input,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 8,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: input + 8,
  };
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(
    sse([
      {
        type: "response.created",
        response: { id, object: "response", status: "in_progress", output: [] },
      },
      ...output.map((item, index) => ({
        type: "response.output_item.done",
        output_index: index,
        item,
      })),
      {
        type: "response.completed",
        response: {
          id,
          object: "response",
          status: "completed",
          output,
          usage,
        },
      },
    ]),
  );
}

const call = (id: string, args: Record<string, unknown> | string): Item => ({
  type: "function_call",
  id: `fc_${id}`,
  call_id: `call_${id}`,
  name: "exec_command",
  arguments: typeof args === "string" ? args : JSON.stringify(args),
  status: "completed",
});

const message = (id: string, text: string): Item => ({
  type: "message",
  id: `msg_${id}`,
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }],
});

/** The text of every function_call_output a request carries. */
function toolOutputs(body: Body) {
  return asArray(body.input)
    .filter(isRecord)
    .filter((item) => item.type === "function_call_output")
    .map(({ output }) =>
      typeof output === "string"
        ? output
        : asArray(output)
            .map((part) =>
              isRecord(part) && typeof part.text === "string" ? part.text : "",
            )
            .join(""),
    );
}

async function startDouble(
  handle: (body: Body, raw: string, response: ServerResponse) => void,
) {
  const server = createServer(
    (request: IncomingMessage, response: ServerResponse) => {
      let raw = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => (raw += chunk));
      request.on("end", () => {
        if (request.method !== "POST" || !request.url?.endsWith("/responses")) {
          response.writeHead(404);
          response.end();
          return;
        }
        const parsed: unknown = JSON.parse(raw);
        handle(isRecord(parsed) ? parsed : {}, raw, response);
      });
    },
  );
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

/**
 * Codex's first request is answered with one padding read whose arguments
 * are exactly `args`; returns the output Codex then sends back for it.
 */
async function readPadding(padding: string, args: string) {
  const root = await mkdtemp(join(tmpdir(), "aa-router-codex-budget-"));
  let returned: string | undefined;
  let requests = 0;
  const double = await startDouble((body, raw, response) => {
    requests += 1;
    if (requests === 1) {
      answer(response, "resp_read", [call("read", args)], raw.length);
      return;
    }
    returned ??= toolOutputs(body).at(-1);
    answer(response, "resp_done", [message("done", "DONE")], raw.length);
  });
  try {
    const workspace = join(root, "workspace");
    const home = join(root, "home");
    await mkdir(workspace);
    await mkdir(join(home, "codex"), { recursive: true });
    await writeFile(join(workspace, CODEX_PADDING_FILE), padding);
    const exit = await new Promise<number | null>((resolveExit, reject) => {
      const child = spawn(
        clientBinaries().codexBin,
        [
          "-a",
          "never",
          "-s",
          "read-only",
          "-m",
          "fixture-model",
          "-c",
          'model_provider="loopback"',
          "-c",
          'model_providers.loopback.name="Loopback"',
          "-c",
          `model_providers.loopback.base_url="${double.baseUrl}/v1"`,
          "-c",
          'model_providers.loopback.env_key="LOOPBACK_KEY"',
          "-c",
          'model_providers.loopback.wire_api="responses"',
          "-c",
          "model_providers.loopback.request_max_retries=0",
          "-c",
          "model_providers.loopback.stream_max_retries=0",
          "-c",
          `tool_output_token_limit=${String(CODEX_COMPACTION.toolOutputTokenLimit)}`,
          "exec",
          "--json",
          "--ignore-rules",
          "--ignore-user-config",
          "--skip-git-repo-check",
          "Read the padding file.",
        ],
        {
          cwd: workspace,
          env: {
            PATH: process.env.PATH,
            HOME: home,
            CODEX_HOME: join(home, "codex"),
            LOOPBACK_KEY: "fixture-loopback-key",
            HTTP_PROXY: "http://127.0.0.1:9",
            HTTPS_PROXY: "http://127.0.0.1:9",
            ALL_PROXY: "http://127.0.0.1:9",
            NO_PROXY: "127.0.0.1,localhost",
          },
          stdio: "ignore",
        },
      );
      child.once("error", reject);
      child.once("exit", resolveExit);
    });
    assert.equal(exit, 0);
    assert.equal(requests, 2, "the read, then the turn's answer");
    return returned ?? "";
  } finally {
    await double.close();
    await rm(root, { recursive: true, force: true });
  }
}

const READ = `cat ${CODEX_PADDING_FILE}`;

test("pinned Codex runs a padding read whose budget is the integer and refuses the same read with a decimal", async () => {
  const padding = compactionPadding(CODEX_COMPACTION.paddingChars);
  const budget = CODEX_COMPACTION.toolOutputTokenLimit;
  const [integer, decimal] = await Promise.all([
    readPadding(
      padding,
      `{"cmd":"${READ}","max_output_tokens":${String(budget)}}`,
    ),
    readPadding(
      padding,
      `{"cmd":"${READ}","max_output_tokens":${String(budget)}.0}`,
    ),
  ]);
  assert.ok(
    integer.includes(padding),
    "the integer budget delivers the whole padding",
  );
  assert.ok(
    !decimal.includes(padding.slice(0, 1_000)),
    "the decimal budget delivers none of it",
  );
  assert.ok(
    decimal.length < 1_000,
    "Codex answers the refused call with a short error",
  );
});

test("pinned Codex delivers the unstated seed's padding whole with no budget, where the stated seed's would be cut", async () => {
  const unstated = compactionPadding(
    CODEX_UNSTATED_SEED.paddingChars,
    CODEX_UNSTATED_SEED.filler,
  );
  const stated = compactionPadding(CODEX_COMPACTION.paddingChars);
  const [whole, cut] = await Promise.all([
    readPadding(unstated, JSON.stringify({ cmd: READ })),
    readPadding(stated, JSON.stringify({ cmd: READ })),
  ]);
  assert.ok(
    whole.includes(unstated),
    "the unstated padding fits Codex's default budget",
  );
  assert.ok(!cut.includes(stated), "the stated padding needs its budget");
});

test("a Codex compaction cell on the unstated seed delivers the padding, compacts, answers READY and finishes its tool turn", async () => {
  const [provider] = CODEX_DECIMAL_BUDGET_PROVIDERS;
  assert.ok(provider !== undefined);
  const seedRead = retargetedCommand({ provider, key: "agent-seed-tool" });
  assert.ok(seedRead !== undefined && seedRead.maxOutputTokens === undefined);
  const padding = compactionPadding(
    CODEX_UNSTATED_SEED.paddingChars,
    CODEX_UNSTATED_SEED.filler,
  );
  const keys: string[] = [];
  let summarizedPadding = false;
  const double = await startDouble((body, raw, response) => {
    const key = classifyExchange("responses", body) ?? "unclassified";
    keys.push(key);
    const id = `${key}_${String(keys.length)}`;
    if (key === "agent-seed-tool") {
      answer(response, id, [call(id, { cmd: seedRead.command })], raw.length);
    } else if (key === "agent-seed-summarize") {
      summarizedPadding ||= toolOutputs(body).some((output) =>
        output.includes(padding),
      );
      answer(
        response,
        id,
        [message(id, "The padding file was read; the task is to reply READY.")],
        raw.length,
      );
    } else if (key === "agent-seed-post-tool") {
      answer(response, id, [message(id, "READY")], raw.length);
    } else if (key === "agent-tool") {
      answer(
        response,
        id,
        [call(id, { cmd: `printf ${TOOL_MARKER}` })],
        raw.length,
      );
    } else if (key === "agent-post-tool") {
      answer(
        response,
        id,
        [message(id, `${TOOL_MARKER} 97 is prime.`)],
        raw.length,
      );
    } else {
      response.writeHead(500);
      response.end();
    }
  });
  const temporaryRoot = await mkdtemp(
    join(tmpdir(), "aa-router-codex-unstated-"),
  );
  try {
    const result = await executeCell(
      {
        id: "codex-unstated-seed",
        scenario: "agent-native-compaction",
        client: "codex-cli",
        protocol: "responses",
        slug: "fixture/codex",
        fidelity: "best_effort",
        static_limitation: undefined,
      },
      {
        ...clientBinaries(),
        stirrupPython: "",
        temporaryRoot,
        apiKey: "fixture-loopback-key",
        baseUrl: double.baseUrl,
        contextWindow: CODEX_COMPACTION.contextWindow,
        autoCompactTokenLimit: CODEX_COMPACTION.autoCompactTokenLimit,
        codexSeed: CODEX_UNSTATED_SEED,
        requestHeaders: {},
      },
    );
    assert.ok(isRecord(result) && isRecord(result.assertions));
    assert.equal(result.assertions.compaction_observed, true);
    assert.ok(
      summarizedPadding,
      "the summarize request carries the whole padding",
    );
    assert.deepEqual(keys, [
      "agent-seed-tool",
      "agent-seed-summarize",
      "agent-seed-post-tool",
      "agent-tool",
      "agent-post-tool",
    ]);
  } finally {
    await double.close();
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});
