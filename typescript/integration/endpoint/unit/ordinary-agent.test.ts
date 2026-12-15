import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { test, vi } from "vitest";
import {
  observeExecution,
  verifyExecution,
  ordinaryCommand,
} from "../clients/ordinary-agent.ts";
import { codingAgentSetup } from "../run/coding-agent-setup.ts";
import { CODING_AGENTS } from "../matrix/coding-agent-pairs.ts";
import { CLIENT_DIALECTS } from "../../../packages/gateway-dashboard/src/model-choice.ts";

test("only the saved program's fresh, executed value can finish a live UUID proof", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "proof-test-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "work");
  await mkdir(cwd);
  const witness = await observeExecution(root, "codex");
  onTestFinished(witness.close);
  // Only the workspace is mounted by a workspace-write executor.
  assert.ok(witness.directory.startsWith(cwd + "/"));
  const run = async (source: string, flags: string[] = []) => {
    await writeFile(join(cwd, "proof.py"), source);
    const { stdout } = await promisify(execFile)(
      "python3",
      [...flags, "proof.py"],
      {
        cwd,
        env: { PATH: process.env.PATH, PYTHONPATH: witness.directory },
      },
    );
    return stdout.trim();
  };
  const events = (tool: string, final = tool) =>
    [
      {
        type: "tool_execution_end",
        isError: false,
        result: { content: [{ type: "text", text: tool }] },
      },
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: final }],
        },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
  await assert.rejects(witness.read(), { code: "ENOENT" });
  await writeFile(join(cwd, "proof.py"), "import uuid; print(uuid.uuid4())");
  await assert.rejects(witness.read(), /Missing execution receipt/u);
  const fake = await run("print('3ecc61a8-e1b2-44dc-a4ae-712b178ae8c9')");
  await assert.rejects(
    verifyExecution(witness, "pi", events(fake)),
    /No uuid\.uuid4\(\) call observed in proof\.py/u,
  );
  // Both a forged transcript and a file in the writable workspace agree.
  // The static program did not generate a UUID and cannot be accepted.
  const fakeDigest = createHash("sha256")
    .update("print('" + fake + "')")
    .digest("hex");
  await writeFile(
    join(witness.directory, "execution.json"),
    JSON.stringify([fake, fakeDigest]),
  );
  await assert.rejects(
    verifyExecution(witness, "pi", events(fake)),
    /No uuid\.uuid4\(\) call observed in proof\.py/u,
  );
  // A different command cannot impersonate proof.py through the pipes either.
  await promisify(execFile)(
    "python3",
    [
      "-c",
      [
        "import fcntl, os",
        "lock = os.open('.tokedex-check/proof.lock', os.O_RDWR)",
        "fcntl.lockf(lock, fcntl.LOCK_EX, 1)",
        "events = os.open('.tokedex-check/events', os.O_WRONLY)",
        "ack = os.open('.tokedex-check/ack', os.O_RDONLY)",
        "os.write(events, b'?')",
        "assert os.read(ack, 1) == b'-'",
      ].join("; "),
    ],
    { cwd },
  );
  await assert.rejects(
    verifyExecution(witness, "pi", events(fake)),
    /Missing execution receipt/u,
  );
  const source = "import uuid; print(uuid.uuid4())";
  // Generating a fresh value in a separate command and copying it into
  // proof.py gives matching tool output and answer, but no fresh execution.
  const { stdout } = await promisify(execFile)("python3", ["-c", source], {
    cwd,
    env: { PATH: process.env.PATH, PYTHONPATH: witness.directory },
  });
  const copied = await run(`print('${stdout.trim()}')`);
  assert.equal(copied, stdout.trim());
  await assert.rejects(
    verifyExecution(witness, "pi", events(copied)),
    /No uuid\.uuid4\(\) call observed in proof\.py/u,
  );
  for (const program of [
    "import uuid; print('UUID:', uuid.uuid4())",
    "import uuid; print(str(uuid.uuid4()) + ' ' * 256 + 'more')",
    "import uuid; print(uuid.uuid4()); [print() for _ in range(64)]; print('more')",
  ]) {
    await run(program);
    await assert.rejects(
      witness.read(),
      /did not print only the generated UUID/u,
    );
  }
  // Even a process that is running the right file cannot substitute
  // unauthenticated pipe data for the value observed by the startup hook.
  const tampered = await run(
    [
      "import os",
      "f = os.open('.tokedex-check/events', os.O_WRONLY)",
      "a = os.open('.tokedex-check/ack', os.O_RDONLY)",
      "os.write(f, b'3ecc61a8-e1b2-44dc-a4ae-712b178ae8c9')",
      "assert os.read(a, 1) == b'-'",
      "print('3ecc61a8-e1b2-44dc-a4ae-712b178ae8c9')",
    ].join("\n"),
  );
  await assert.rejects(
    verifyExecution(witness, "pi", events(tampered)),
    /Missing execution receipt/u,
  );
  const unbuffered = await run(source, ["-u"]);
  assert.equal(
    (await verifyExecution(witness, "pi", events(unbuffered))).uuid,
    unbuffered,
  );
  const real = await run(source);
  assert.equal((await verifyExecution(witness, "pi", events(real))).uuid, real);
  await assert.rejects(
    verifyExecution(witness, "pi", events(real, fake)),
    /incorrect final UUID/u,
  );
  await assert.rejects(
    verifyExecution(witness, "pi", events(fake, real)),
    /tool output/u,
  );
  const cline = (summary: string) =>
    [
      {
        event: {
          type: "content_end",
          contentType: "tool",
          toolName: "run_commands",
          output: [{ query: "python3 proof.py", result: real, success: true }],
        },
      },
      { event: { type: "content_end", contentType: "text", text: real } },
      {
        event: {
          type: "content_end",
          contentType: "tool",
          toolName: "submit_and_exit",
          output: "Submission recorded: " + summary,
        },
      },
      {
        type: "run_result",
        finishReason: "completed",
        text: "Submission recorded: " + summary,
      },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
  assert.equal(
    (await verifyExecution(witness, "cline", cline(real))).uuid,
    real,
  );
  await assert.rejects(
    verifyExecution(witness, "cline", cline(fake)),
    /earlier answer/u,
  );
  await assert.rejects(
    verifyExecution(witness, "cline", cline(unbuffered + " and " + real)),
    /execution UUID and another UUID/u,
  );
  await assert.rejects(
    verifyExecution(
      witness,
      "cline",
      cline(real).split("\n").slice(0, -1).join("\n"),
    ),
    /Missing completed Cline final submission/u,
  );
  await writeFile(join(cwd, "proof.py"), "# replaced");
  await assert.rejects(
    verifyExecution(witness, "pi", events(real)),
    /must match/u,
  );
});

test("an identically named program outside the project cannot earn a UUID receipt", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "proof path-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const work = join(root, "work");
  await mkdir(work);
  const witness = await observeExecution(root, "pi");
  onTestFinished(witness.close);
  const run = async (cwd: string, script: string) => {
    const { stdout } = await promisify(execFile)("python3", [script], {
      cwd,
      env: { PATH: process.env.PATH, PYTHONPATH: witness.directory },
    });
    return stdout.trim();
  };
  const source = "import uuid; print(uuid.uuid4())";
  await writeFile(join(work, "proof.py"), "print('never executed')");
  await writeFile(join(root, "proof.py"), source);
  await run(root, "proof.py");
  await assert.rejects(witness.read(), /Missing execution receipt/u);

  await writeFile(join(work, "proof.py"), source);
  await symlink(work, join(root, "alias"));
  const digest = createHash("sha256").update(source).digest("hex");
  for (const [cwd, script] of [
    [work, "proof.py"],
    [work, "./proof.py"],
    [root, "work/proof.py"],
    [root, "alias/proof.py"],
    [root, join(work, "proof.py")],
  ] as const) {
    const value = await run(cwd, script);
    assert.deepEqual(await witness.read(), [value, digest]);
  }
});

for (const agent of ["cline", "mirror", "deepseek-harness"]) {
  test(
    agent +
      " witnesses the last execution within its ordinary filesystem and environment",
    async ({ onTestFinished }) => {
      const root = await mkdtemp(join(tmpdir(), "agent-proof-"));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      const cwd = join(root, "work");
      await mkdir(cwd);
      const witness = await observeExecution(root, agent);
      onTestFinished(witness.close);
      // DeepSeek Harness remounts the workspace on top of an empty /tmp.
      const files = agent === "deepseek-harness" ? [".tokedex-check"] : [];
      assert.deepEqual(await readdir(cwd), files);
      if (agent === "deepseek-harness")
        assert.equal(witness.directory, join(cwd, ".tokedex-check"));
      const run = async (source: string, python = "python3") => {
        await writeFile(join(cwd, "proof.py"), source);
        const { stdout } = await promisify(execFile)(python, ["proof.py"], {
          cwd,
          // Mirror's daemon forwards HOME and PATH only.
          env: {
            HOME: root,
            PATH: process.env.PATH,
            ...(agent === "mirror" ? {} : { PYTHONPATH: witness.directory }),
          },
        });
        return stdout.trim();
      };
      const source = "import uuid; print(uuid.uuid4())";
      const first = await run(source);
      const last = await run(source);
      assert.notEqual(first, last);
      const digest = createHash("sha256").update(source).digest("hex");
      assert.deepEqual(await witness.read(), [last, digest]);
      if (agent === "mirror" && process.platform === "darwin") {
        const system = await run(source, "/usr/bin/python3");
        assert.deepEqual(await witness.read(), [system, digest]);
      }
      await run(`print('${last}')`);
      await assert.rejects(witness.read(), /No uuid\.uuid4/u);
      assert.deepEqual((await readdir(cwd)).sort(), [...files, "proof.py"]);
    },
  );
}

test("Codex login shells can use the system Python but cannot substitute a workspace interpreter", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "codex-proof-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "work");
  await mkdir(cwd);
  const linux = process.platform === "linux";
  if (linux) {
    // Reproduce setup-python even when CI happens to have only one interpreter.
    // A copy has a different inode. A symlink would hide the regression.
    await copyFile("/usr/bin/python3", join(root, "python3"));
    vi.stubEnv("PATH", root + ":" + process.env.PATH);
  }
  const witness = await observeExecution(root, "codex").finally(() =>
    vi.unstubAllEnvs(),
  );
  onTestFinished(witness.close);
  const run = async (script: string, python = "python3") => {
    await writeFile(join(cwd, "proof.py"), script);
    // Use the login shell's system PATH without sourcing anyone's profile.
    const { stdout } = await promisify(execFile)(python, ["proof.py"], {
      cwd,
      env: {
        HOME: root,
        PATH: linux ? "/usr/bin:/bin" : process.env.PATH,
        PYTHONPATH: witness.directory,
        PYTHONDONTWRITEBYTECODE: "1",
      },
    });
    const events = [
      { type: "command_execution", exit_code: 0, aggregated_output: stdout },
      { type: "agent_message", text: stdout.trim() },
    ]
      .map((item) => JSON.stringify({ type: "item.completed", item }))
      .join("\n");
    return verifyExecution(witness, "codex", events);
  };
  const source = "import uuid; print(uuid.uuid4())";
  const proof = await run(source);
  if (process.platform === "darwin") {
    const apple = await run(source, "/usr/bin/python3");
    assert.equal(apple.fileHash, proof.fileHash);
  }
  assert.equal(
    proof.fileHash,
    createHash("sha256").update(source).digest("hex"),
  );
  await assert.rejects(
    run("import uuid; uuid.uuid4(); print(uuid.uuid4())"),
    /Multiple uuid\.uuid4\(\) calls observed in proof\.py/u,
  );
  if (linux) {
    await copyFile("/usr/bin/python3", join(cwd, "python3"));
    await assert.rejects(
      run(source, "./python3"),
      /Missing execution receipt/u,
    );
  }
});

test("paid clients use the generated connection without a restricted menu or replacement instructions", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "ordinary-launch-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  for (const [agent, { client }] of Object.entries(CODING_AGENTS)) {
    const root = join(directory, agent);
    const work = join(root, "work");
    await mkdir(work, { recursive: true });
    const setup = codingAgentSetup(
      {
        id: agent,
        agent,
        client,
        model: "fixture/rocket",
        routes: Object.entries(CLIENT_DIALECTS).map(([api, dialect]) => ({
          protocol:
            api === "chat"
              ? "chat-completions"
              : (api as "responses" | "messages"),
          clientDialectId: dialect,
          contextWindow: 8192,
          deploymentIds: ["fixture"],
        })),
      },
      (_model, dialect) => ({
        providerDialectIds: [dialect],
        reasoningEfforts: ["medium"],
        reasoningModes: [],
        fidelityModes: ["strict"],
        toolNamespaceModes: ["strict"],
        contextWindowTokens: 8192,
      }),
    );
    const command = await ordinaryCommand(
      setup,
      "http://localhost:8080",
      root,
      work,
      "uuid",
      "",
    );
    assert.doesNotMatch(
      command,
      /--(?:available-tools|tools|bare|system-prompt|ignore-rules|disable-builtin-mcps|deny-tool|disable-web-search)\b|--disable['" ]+plugins|read-only/u,
      agent,
    );
    if (agent === "claude-code") {
      const search = await ordinaryCommand(
        setup,
        "http://localhost:8080",
        root,
        work,
        "search",
        "",
      );
      assert.match(search, /--allowedTools [^\n]*WebSearch/u);
      assert.doesNotMatch(search, /Bash\(/u);
      const smoke = await ordinaryCommand(
        setup,
        "http://localhost:8080",
        root,
        work,
        "smoke",
        "123456789",
      );
      assert.match(smoke, /Bash\(cat result\.txt\)/u);
      assert.doesNotMatch(smoke, /WebSearch|Bash\(python3/u);
      assert.match(command, /--permission-mode acceptEdits/u);
      assert.match(command, /Bash\(python3 proof\.py\)/u);
      assert.doesNotMatch(command, /WebSearch|Bash\(cat/u);
      const relative = "'Bash(python3 proof.py)' 'Bash(python3 ./proof.py)'";
      for (const [workspace, expected] of [
        [
          "/tmp/agent-123/work",
          relative + " 'Bash(python3 /tmp/agent-123/work/proof.py)'",
        ],
        ["/tmp/agent */work", relative],
        ["/tmp/agent*/work", relative],
        ["/tmp/agent),Bash(*)/work", relative],
      ] as const) {
        const launch = await ordinaryCommand(
          setup,
          "http://localhost:8080",
          root,
          workspace,
          "uuid",
          "",
        );
        assert.equal(
          launch.split("--allowedTools ")[1],
          expected + " --no-session-persistence",
        );
      }
    }
    if (agent === "codex") assert.match(command, /workspace-write/u);
    if (agent !== "mirror") {
      assert.match(command, /Each time proof\.py runs/u, agent);
      assert.match(command, /print only that UUID/u, agent);
      assert.match(command, /Run python3 proof\.py once/u, agent);
      assert.match(command, /leave the file in place/u, agent);
      assert.match(
        command,
        /exact UUID printed by the last run in your final summary\. Include no other UUIDs/u,
        agent,
      );
    }
    if (agent === "mirror") assert.match(command, /MIRROR_MODELS_CONFIG/u);
    if (agent === "cline") assert.match(command, /cline auth/u);
  }
});
