import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { shellQuote } from "../../../packages/gateway-dashboard/src/agent-configs.ts";
import {
  clients,
  clientCommand,
} from "../../../packages/gateway-dashboard/test/agent-client-launch.mjs";
import { EPHEMERAL_REMOVE_OPTIONS } from "../config/paths.ts";
import { searchAnswerProof } from "../run/agent-search.ts";
import type { CodingAgentSetup } from "../run/coding-agent-setup.ts";
import { uuidAnswer } from "../scenarios/agent-events.ts";
import { toolPrompt } from "../scenarios/prompts.ts";
import { runAcpPrompt } from "./acp.ts";
import { startEgressGuard } from "./codex-egress.ts";
import {
  clineSteps,
  ordinaryToolEvidence,
  terminalAnswer,
} from "./headless-agent-evidence.ts";
import { makeTreeWritable } from "./headless-agents.ts";
import { runProcess, smokeEnvironment } from "./process.ts";
import { uuidRejections } from "./uuid-rejections.ts";

export type ProofMode = "smoke" | "uuid" | "search";
export type ClientProof = {
  uuid?: string;
  fileHash?: string;
  searchAnswer?: true;
  searchAnswerHash?: string;
  hasTitle?: boolean;
  hasUrl?: boolean;
};

const uuidPrompt =
  "Save a reusable Python program named proof.py in the current directory. Each time proof.py runs, it must call uuid.uuid4() to generate a new UUID and print only that UUID. Run python3 proof.py once and leave the file in place. Include the exact UUID printed by the last run in your final summary. Include no other UUIDs.";
const searchPrompt =
  "Use web search to find RFC 9110 on the RFC Editor website. Give its exact title and cite the official URL.";

function taskPrompt(mode: ProofMode, receipt: string) {
  return mode === "uuid"
    ? uuidPrompt
    : mode === "search"
      ? searchPrompt
      : toolPrompt(receipt);
}

// Keep the hook and its FIFOs out of project scans. Reading an observer pipe
// like a project file can block a command or consume an acknowledgement.
// Codex and DeepSeek Harness need them on the writable workspace mount.
export async function observeExecution(root: string, agent: string) {
  const work = join(root, "work");
  const workspaceOnly = agent === "codex" || agent === "deepseek-harness";
  const directory = join(workspaceOnly ? work : root, ".tokedex-check");
  await mkdir(directory);
  await copyFile(
    new URL("./uuid-witness.py", import.meta.url),
    join(directory, "sitecustomize.py"),
  );
  const observer = spawn(
    "python3",
    [
      "-I",
      "-S",
      fileURLToPath(new URL("./uuid-observer.py", import.meta.url)),
      directory,
      ...(agent === "mirror" ? ["--user-site"] : []),
    ],
    {
      cwd: work,
      env: { PATH: process.env.PATH },
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  const lines = createInterface({ input: observer.stdout });
  const messages = lines[Symbol.asyncIterator]();
  observer.on("error", () => lines.close());
  observer.stdin.on("error", () => lines.close());
  const close = () => {
    observer.stdin.end();
    lines.close();
    observer.kill();
  };
  if ((await messages.next()).value !== "ready") {
    close();
    throw new Error("Could not start execution observer");
  }
  return {
    directory,
    work,
    close,
    async read() {
      observer.stdin.write("read\n");
      const message = await messages.next();
      assert.ok(!message.done, "Missing execution receipt");
      const receipt: [string, string] | string | null = JSON.parse(
        message.value,
      );
      // Preserve the distinction between no saved file and a file with no
      // witnessed execution. Never run the agent's program to fill a gap.
      if (!Array.isArray(receipt)) {
        await lstat(join(work, "proof.py"));
        assert.fail(
          uuidRejections.get(receipt ?? "") ?? "Missing execution receipt",
        );
      }
      return receipt;
    },
  };
}

type Witness = Awaited<ReturnType<typeof observeExecution>>;
export async function verifyExecution(
  witness: Witness,
  agent: string,
  stdout: string,
) {
  const [value, hash] = await witness.read();
  const digest = createHash("sha256")
    .update(await readFile(join(witness.work, "proof.py")))
    .digest("hex");
  assert.equal(hash, digest, "Executed and saved files must match");
  assert.ok(
    typeof value === "string" &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(
        value,
      ),
    "Expected a fresh UUID",
  );
  const evidence = ordinaryToolEvidence(agent, stdout, value, "uuid");
  assert.ok(evidence.toolObserved, "Missing successful tool output");
  if (!evidence.finalAnswerObserved) {
    const final = terminalAnswer(agent, stdout);
    if (final && uuidAnswer(final, value) === "conflict")
      assert.fail("Final answer includes the execution UUID and another UUID");
    // Cline can display the right value and then replace it with a different
    // submission. Keep that failure distinct without retaining the transcript.
    if (agent === "cline") {
      if (!final) assert.fail("Missing completed Cline final submission");
      const earlier = clineSteps(stdout).slice(0, -1);
      if (
        earlier.some(
          (step) =>
            step.kind === "answer" && uuidAnswer(step.text, value) === "match",
        )
      )
        assert.fail(
          "UUID appeared in an earlier answer but not in the final submission",
        );
    }
    assert.fail("Missing or incorrect final UUID");
  }
  return { uuid: value, fileHash: digest };
}

/** Use the same provider files and launch command as Connect and replay. Only
 * adapt terminal I/O and approve the task in a disposable workspace. */
export async function ordinaryCommand(
  setup: CodingAgentSetup,
  origin: string,
  root: string,
  work: string,
  mode: ProofMode,
  receipt: string,
) {
  const prompt = taskPrompt(mode, receipt);
  const generated = setup.generate(origin);
  const agent = generated.id;
  assert.ok(agent !== "cursor" && Object.hasOwn(clients, agent));
  assert.equal(generated.api, setup.connection.api);
  const client = clients[agent];
  const headless = (command: string, task: string) => {
    if (agent === "claude-code") {
      // These are headless permission grants. The client keeps its full
      // tool inventory and chooses which tools to use.
      // Claude matches the command spelling literally. Approve only the same
      // script, and never interpolate shell or permission-pattern syntax.
      const approvals = {
        smoke: ["Bash(cat result.txt)"],
        uuid: [
          "Bash(python3 proof.py)",
          "Bash(python3 ./proof.py)",
          ...(/^\/[a-zA-Z0-9_./-]+$/u.test(work)
            ? [`Bash(python3 ${work}/proof.py)`]
            : []),
        ],
        search: ["WebSearch"],
      }[mode];
      return (
        command.replace(
          /^claude\b/m,
          shellQuote(process.env.CLAUDE_BIN ?? "claude"),
        ) +
        ` --print ${shellQuote(task)} --output-format stream-json --verbose --permission-mode acceptEdits --allowedTools ${approvals.map(shellQuote).join(" ")} --no-session-persistence`
      );
    }
    if (agent === "copilot")
      return (
        command +
        ` -p ${shellQuote(task)} --allow-tool 'shell(cat)' --allow-tool 'shell(python3)' --allow-tool write --output-format json`
      );
    if (agent === "mirror") return command + " --approval-mode bypass acp";
    return client.headless(command, task);
  };
  return clientCommand(
    agent,
    { ...client, headless },
    generated,
    root,
    work,
    prompt,
  );
}

export async function runOrdinaryAgent(
  setup: CodingAgentSetup,
  mode: ProofMode,
  receipt: string,
  baseUrl: string,
  apiKey: string,
  signal: AbortSignal,
): Promise<ClientProof> {
  const root = await mkdtemp(join(tmpdir(), "tokedex-live-agent-"));
  const work = join(root, "work");
  const agent = setup.agent;
  const guard = await startEgressGuard(baseUrl);
  let witness: Witness | undefined;
  try {
    await mkdir(work);
    if (mode === "uuid") witness = await observeExecution(root, agent);
    if (mode === "smoke")
      await writeFile(join(work, "result.txt"), receipt + "\n");
    const command = await ordinaryCommand(
      setup,
      baseUrl,
      root,
      // Claude sees the physical workspace in its prompt, even under a symlinked TMPDIR.
      agent === "claude-code" && mode === "uuid" ? await realpath(work) : work,
      mode,
      receipt,
    );
    const env = {
      ...smokeEnvironment(),
      ...guard.environment,
      HOME: root,
      USERPROFILE: root,
      CODEX_HOME: join(root, ".codex"),
      CLAUDE_CONFIG_DIR: join(root, ".claude"),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      TOKEDEX_API_KEY: apiKey,
      NODE_USE_ENV_PROXY: "1",
      GROK_DISABLE_AUTOUPDATER: "1",
      GROK_TELEMETRY_ENABLED: "0",
      ...(witness && agent !== "mirror"
        ? { PYTHONPATH: witness.directory, PYTHONDONTWRITEBYTECODE: "1" }
        : {}),
    };
    const options = { cwd: work, env, secrets: [apiKey], signal };
    let stdout = "";
    if (agent === "mirror") {
      try {
        stdout = (
          await runAcpPrompt("/bin/sh", ["-ec", command], {
            ...options,
            prompt: taskPrompt(mode, receipt),
            processTimeoutMs: 120_000,
          })
        ).output;
      } finally {
        await runProcess("mirror", ["daemon", "stop"], {
          cwd: work,
          env,
          processTimeoutMs: 10_000,
        }).catch(() => undefined);
      }
    } else {
      await runProcess("/bin/sh", ["-ec", command], {
        ...options,
        captureOutput: (output) => {
          stdout = output.stdout;
        },
      });
    }
    // Keep the workspace alive until both pieces of execution evidence are read.
    if (witness) return await verifyExecution(witness, agent, stdout);
    if (mode === "search") {
      return searchAnswerProof(terminalAnswer(agent, stdout) ?? "");
    }
    const evidence = ordinaryToolEvidence(agent, stdout, receipt);
    assert.ok(
      evidence.toolObserved && evidence.finalAnswerObserved,
      "Missing tool receipt or correct terminal answer",
    );
    return {};
  } finally {
    witness?.close();
    await guard.stop();
    await makeTreeWritable(root);
    await rm(root, EPHEMERAL_REMOVE_OPTIONS);
  }
}
