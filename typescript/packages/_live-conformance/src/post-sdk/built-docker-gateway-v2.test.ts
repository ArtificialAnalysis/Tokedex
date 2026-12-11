import { validateCompiledAuthority as validateCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-authority';
import assert from "node:assert/strict";
import { onTestFinished, test, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import {
  contentDigest,
} from "@tokedex/provider-configuration";
import { getCompiledProviderConfiguration } from "@tokedex/provider-runtime-assets/compiled-runtime-authority";
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { createCallBudget } from "../framework/call-budget.js";
import { planInstalledScenariosV2 as planScenarios } from './installed-plan-v2.js';
import { authorizationForPlan } from "../framework/testing/harness.js";
import {
  createPostSdkRunBindingV2,
  createPostSdkV2Authorization,
} from "./binding-v2.js";
import { createPostSdkCurrentConfigManifestV2 } from "./manifest-v2.js";
import { buildDockerSuiteImageV2, dockerSuiteImageTag, removeDockerSuiteImageV2, startSharedBuiltDockerGateway } from "./built-docker-image-artifact.js";
import {
  createNativeTransportPortV2,
  createPreparedExecutorPortV2,
  createPrerequisitePortV2,
} from "./ports-v2.js";
import {
  createFinalEvidenceV2,
  createRunControllerV2,
} from "./run-controller-v2.js";
import {
  nativeRequestPredicateForGroupV2,
  POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2,
} from "./gateway-cell-fixtures-v2.js";
import { POST_SDK_OFFLINE_GATEWAY_CELLS_V2 } from "./cohort-v2.js";
import {
  assertEnvSecretsRedactedV2,
  cleanupDockerChildrenV2,
  createBuiltDockerGatewayExecutionV2,
  dockerFailureDiagnosticsV2,
  dockerFailureErrorV2,
  publishDockerCallBindingV2,
  runDockerCellWithDiagnosticsV2,
  runDockerCommandV2,
  waitForDockerGatewayV2,
  DockerCommandFailureV2,
} from "./built-docker-gateway-v2.js";

function causeMessages(error: unknown): string[] {
  const messages: string[] = [];
  for (let current = error; current instanceof Error; current = current.cause) messages.push(current.message);
  return messages;
}

function invokeReport(body: string, overrides: Record<string, unknown> = {}): string {
  const bytes = Buffer.from(body, "utf8");
  return JSON.stringify({ status: 200, contentLength: String(bytes.length), transferEncoding: null, complete: true, events: ["headers@5", "end@6"], bytes: bytes.length, body: bytes.toString("base64"), ...overrides });
}

const isInContainerModule = (args: readonly string[]) => args[0] === "exec" && args.at(-1) === "-";
/** The module that mints the gateway's inference key; its source, not its argv, tells it from the public request. */
const isInferenceKeyMint = (args: readonly string[], input?: string) => isInContainerModule(args) && input?.includes("/control/v1/inference-keys") === true;
/** The public request; the gateway's other in-container modules (the mint, the egress and relay probes) are not it. */
const isPublicInvoke = (args: readonly string[], input?: string) => isInContainerModule(args) && input?.includes("post-sdk-public-invoke.json") === true;
const MINTED_KEY = "fixture-inference-key";

test("Docker cell collects its original failure before cleanup and retains it when cleanup also fails", async () => {
  const original = new Error("cell assertion failed");
  const decorated = new Error("captured diagnostics", { cause: original });
  const events: string[] = [];
  await assert.rejects(runDockerCellWithDiagnosticsV2({
    run: async () => { throw original; },
    failure: async (error) => {
      assert.equal(error, original);
      events.push("capture started");
      await Promise.resolve();
      events.push("capture complete");
      return decorated;
    },
    cleanup: async () => {
      events.push("cleanup");
      throw new Error("cleanup failed");
    },
  }), (error) => error instanceof Error && error === decorated && error.cause === original);
  assert.deepEqual(events, ["capture started", "capture complete", "cleanup"]);
});

test("Docker child cleanup attempts both removals and fails closed", async () => {
  const attempts: string[] = [];
  let unusable = false;
  const dockerCommand: typeof runDockerCommandV2 = async (args) => {
    attempts.push(args[2]!);
    if (args[2] === "fixture-container") throw new Error("container cleanup failed");
    return "";
  };
  await assert.rejects(
    cleanupDockerChildrenV2({
      container: "fixture-container",
      sidecar: "fixture-sidecar",
      onFailure: () => { unusable = true; },
      dockerCommand,
    }),
    /container cleanup failed/u,
  );
  assert.deepEqual(attempts, ["fixture-container", "fixture-sidecar"]);
  assert.equal(unusable, true);
});

test("Docker failure diagnostics carry the gateway error and each container's state and log tail, redacted and bounded", async () => {
  const commands: string[] = [];
  const dockerCommand: typeof runDockerCommandV2 = async (args) => {
    commands.push(args.join(" "));
    if (args[0] === "inspect") return '{"Status":"exited","ExitCode":1}';
    if (args.at(-1) === "fixture-sidecar") throw new Error("logs failed near synthetic-secret");
    return `${"x".repeat(20_000)}\nlast line near synthetic-secret`;
  };
  const failure = new Error("executor-rejected-before-transport", { cause: new Error("gateway returned 502 near synthetic-secret") });
  const text = await dockerFailureDiagnosticsV2({ error: failure, children: { gateway: "fixture-container", sidecar: "fixture-sidecar" }, secrets: ["synthetic-secret"], dockerCommand });
  assert.doesNotMatch(text, /synthetic-secret/u);
  assert.match(text, /^gateway=gateway returned 502 near «redacted»$/mu);
  assert.match(text, /^gateway state:\n\{"Status":"exited","ExitCode":1\}$/mu);
  const gatewayLogs = /^gateway logs:\n([^]*?)\nsidecar state:/mu.exec(text)?.[1];
  assert.ok(
    gatewayLogs !== undefined &&
      Buffer.byteLength(gatewayLogs, "utf8") === 4_096 &&
      gatewayLogs.endsWith("last line near «redacted»"),
    String(gatewayLogs?.length),
  );
  assert.match(text, /^sidecar logs:\nunavailable: logs failed near «redacted»$/mu);
  assert.deepEqual(commands, [
    "inspect --format {{json .State}} fixture-container",
    "logs --timestamps fixture-container",
    "inspect --format {{json .State}} fixture-sidecar",
    "logs --timestamps fixture-sidecar",
  ]);

  const unstarted = await dockerFailureDiagnosticsV2({ error: new Error("assertion"), children: { gateway: undefined, sidecar: undefined }, secrets: [], dockerCommand });
  assert.equal(unstarted, "gateway: not started\nsidecar: not started");
  const reader = await dockerFailureDiagnosticsV2({ error: new Error("assertion"), children: { "binding reader": "fixture-reader" }, secrets: [], dockerCommand });
  assert.equal(reader, 'binding reader state:\n{"Status":"exited","ExitCode":1}\nbinding reader logs:\n' + `${"x".repeat(20_000)}\nlast line near synthetic-secret`.slice(-4_096));
  assert.doesNotMatch(reader, /gateway|sidecar/u);
});

test("a Docker run refuses a secret-named env value its failure diagnostics would not redact", () => {
  const secrets = ["synthetic-key", "synthetic-token"];
  assert.doesNotThrow(() => assertEnvSecretsRedactedV2(["run", "--env", "OPENAI_API_KEY=synthetic-key", "--env", "SESSION_TOKEN=synthetic-token", "--env", "NODE_OPTIONS=--import=x", "--env", "POST_SDK_RELAY_PORT=4000"], secrets));
  for (const name of [
    "NEW_API_KEY", "NEW_API_KEYS", "OPENAI_APIKEY", "NEW_TOKEN", "NEW_SECRET", "DB_PASSWORD",
    "SERVICE_CREDENTIALS", "GCP_CREDENTIAL_JSON", "BASIC_AUTH", "auth_header",
  ]) {
    assert.throws(
      () =>
        assertEnvSecretsRedactedV2(
          ["run", "--env", `${name}=unlisted`],
          secrets,
        ),
      new RegExp(`--env ${name} is not among the secrets`, "u"),
      name,
    );
  }
  assert.doesNotThrow(() => assertEnvSecretsRedactedV2(["run", "--env", "OAUTH_REDIRECT_PORT=4000", "--env", "MONKEY_COUNT=3"], secrets));
});

test("each published call binding replaces the previous call's and is handed to the gateway's user in one docker exec", async () => {
  const qa = await mkdtemp(join(tmpdir(), "docker-call-binding-"));
  const commands: string[][] = [];
  const dockerCommand: typeof runDockerCommandV2 = async (args) => {
    commands.push([...args]);
    return "";
  };
  try {
    for (const binding of ["first call", "second call"]) {
      await publishDockerCallBindingV2({ qa, container: "fixture-container", binding, signal: new AbortController().signal, dockerCommand });
      assert.equal(await readFile(join(qa, "active-call.json"), "utf8"), binding);
    }
    assert.deepEqual(await readdir(qa), ["active-call.json"]);
    const seal = ["exec", "--user", "0:0", "fixture-container", "sh", "-c", "chown node:node /qa/active-call.json && chmod 600 /qa/active-call.json"];
    assert.deepEqual(commands, [seal, seal]);
  } finally {
    await rm(qa, { recursive: true, force: true });
  }
});

function dockerControllerFixture(
  gateway: ReturnType<typeof createBuiltDockerGatewayExecutionV2>,
  onNativeDispatch: () => void,
  calls = 3,
) {
  const cell = POST_SDK_OFFLINE_GATEWAY_CELLS_V2[0]!;
  const compiled = validateCompiledProviderConfiguration(
    COMPILED_PROVIDER_CONFIGURATION,
  );
  const plan = planScenarios(
    createPostSdkCurrentConfigManifestV2({
      compiled,
      reviewId: "review.docker-diagnostics.fixture",
      implementationClosureDigest: contentDigest("docker-diagnostics.fixture", {
        closure: 1,
      }),
      caseId: "docker-three-turn-diagnostics",
      groupId: cell.groupId,
      minCalls: calls,
      maxCalls: calls,
      // The Chat Group is translated onto Responses, whose history contract it binds.
      behaviorContractIds: ["behavior.responses.history.v1"],
    }),
    compiled,
  );
  const authorization = authorizationForPlan(plan);
  const binding = createPostSdkRunBindingV2({
    plan,
    authorization,
    budget: createCallBudget({
      budgetId: "docker-diagnostics.fixture",
      authorization,
    }),
    compiled,
    v2Authorization: createPostSdkV2Authorization({
      plan,
      authorization,
      compiled,
      selections: [
        {
          caseId: plan.orderedCases[0]!.scenario.caseId,
          groupId: cell.groupId,
        },
      ],
    }),
    cases: plan.orderedCases.map((authority) => ({
      authority,
      groupId: cell.groupId,
      deploymentId: authority.scenario.route.deploymentId,
      operationId: authority.scenario.route.operationId,
    })),
  });
  const item = binding.cases[0]!;
  const port = {
    implementationId: item.authority.scenario.route.trustedImplementationId,
    revision: item.authority.executorContractRevision,
    implementationClosureDigest: item.authority.implementationClosureDigest,
    compiledConfigurationDigest: compiled.contentDigest,
    compiledConfigurationRevision: compiled.revision,
    groupId: cell.groupId,
    groupAuthorityDigest: item.groupAuthorityDigest!,
  };
  const controller = createRunControllerV2({
    binding,
    prerequisites: [
      createPrerequisitePortV2({ binding: port, acquire: () => true }),
    ],
    transport: [
      createNativeTransportPortV2({
        binding: port,
        dispatch: async () => {
          onNativeDispatch();
          return new Response("{}");
        },
      }),
    ],
    executors: [
      createPreparedExecutorPortV2({
        binding: port,
        execute: async ({
          resolvePrerequisite,
          nativeTransport,
          signal,
          caseBinding,
          reservation,
        }) => {
          resolvePrerequisite();
          await nativeTransport();
          return gateway.execute({
            proxyEndpoint: "http://post-sdk-relay:4321",
            relayCapability: "fixture-relay",
            nativeRequestPredicate: nativeRequestPredicateForGroupV2(
              compiled,
              cell.groupId,
              false,
            ),
            signal,
            caseBinding,
            reservation,
          });
        },
      }),
    ],
  });
  return { controller, caseId: item.authority.scenario.caseId };
}

test("a third-turn Docker controller failure visibly retains diagnostics before child cleanup", async (t) => {
  const qa = await mkdtemp(join(tmpdir(), "docker-diagnostic-session-"));
  const messages: string[] = [];
  const consoleError = vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => {
    messages.push(values.map(String).join(" "));
  });
  onTestFinished(() => consoleError.mockRestore());
  const commands: string[][] = [];
  let turns = 0;
  let nativeCalls = 0;
  const secrets = [
    "fixture-master",
    ...Object.values(POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2),
  ];
  const original = new Error(`third-turn gateway failure ${secrets.join(" ")}`);
  const dockerCommand: typeof runDockerCommandV2 = async (args, input) => {
    commands.push([...args]);
    if (isInferenceKeyMint(args, input)) return MINTED_KEY;
    if (
      isPublicInvoke(args, input)
    ) {
      turns += 1;
      if (turns === 3) throw original;
      return invokeReport(`public turn ${turns}`);
    }
    if (args[0] === "inspect") return '{"Status":"running","ExitCode":0}';
    if (args[0] === "logs" && args.includes("--timestamps"))
      return `child tail ${secrets.join(" ")}`;
    return "";
  };
  const cell = POST_SDK_OFFLINE_GATEWAY_CELLS_V2[0]!;
  const gateway = createBuiltDockerGatewayExecutionV2(
    {
      cell,
      tag: "fixture-image",
      network: "fixture-network",
      qa,
      state: join(qa, "state"),
      masterKey: secrets[0]!,
      failureDiagnostics: { secrets },
      dockerCommand,
    },
    {
      nextRequest: () => ({ path: "/v1/responses", headers: {}, body: "{}" }),
      assertResponse: () => "continue",
    },
  );
  const { controller, caseId } = dockerControllerFixture(gateway, () => {
    nativeCalls += 1;
  });
  try {
    const run = (callNumber: number) =>
      controller.run({
        caseId,
        callNumber,
        validateRequest: () => undefined,
        signal: new AbortController().signal,
        timeoutMs: 5_000,
      });
    await run(1);
    await run(2);
    let closedError: Error | undefined;
    await assert.rejects(run(3), (error: unknown) => {
      if (!(error instanceof Error) || error.message !== "executor-rejected")
        return false;
      closedError = error;
      return true;
    });
    const collectedCommands = commands.length;
    const outerError = await gateway.failure(closedError);
    const redactedOriginal = `third-turn gateway failure ${secrets.map(() => "«redacted»").join(" ")}`;
    assert.deepEqual(causeMessages(outerError).slice(1), ["executor-rejected", redactedOriginal]);
    assert.equal(
      commands.length,
      collectedCommands,
      "outer cell catch reuses pre-cleanup diagnostics",
    );
    assert.ok(closedError?.cause instanceof Error);
    assert.deepEqual(causeMessages(closedError.cause).slice(1), [redactedOriginal]);
    assert.equal(nativeCalls, 3);
    assert.equal(turns, 3);
    assert.deepEqual(messages, [], "diagnostics travel in the error message, not the console");
    const visible = outerError.message;
    assert.match(visible, /^executor-rejected\ngateway=third-turn gateway failure/u);
    for (const secret of secrets) assert.ok(!visible.includes(secret));
    assert.match(
      visible,
      /gateway state:\n\{"Status":"running","ExitCode":0\}/u,
    );
    assert.match(visible, /sidecar logs:\nchild tail/u);
    const inspected = commands
      .filter((args) => args[0] === "inspect")
      .map((args) => args.at(-1)!);
    assert.equal(inspected.length, 2);
    for (const name of inspected)
      assert.ok(
        commands.findIndex(
          (args) => args[0] === "inspect" && args.at(-1) === name,
        ) <
          commands.findIndex(
            (args) => args[0] === "rm" && args.at(-1) === name,
          ),
      );
    controller.finalize();
    const evidence = createFinalEvidenceV2(controller);
    assert.deepEqual(
      [evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls],
      [3, 3, 3],
    );
    assert.equal(evidence.reason, "executor-rejected");
  } finally {
    await gateway.close();
    await rm(qa, { recursive: true, force: true });
  }
});

test("a decorated Docker failure prints no known secret and no uncapped section through its cause chain", async () => {
  const secret = "fixture-master-secret";
  const output = `${"x".repeat(20_000)} tail`;
  const commandFailure = new Error(`docker exec fixture node --eval fetch(url, { headers: { authorization: 'Bearer ${secret}' } }) exited 1: ${output}`, {
    cause: new Error(`socket closed after ${secret}`),
  });
  const executionFailure = await dockerFailureErrorV2({ error: commandFailure, children: {}, secrets: [secret] });
  const closed = new Error("executor-rejected", { cause: executionFailure });
  const outer = await dockerFailureErrorV2({ error: closed, children: {}, secrets: [secret] });
  for (const failure of [executionFailure, outer]) {
    const rendered = inspect(failure, { depth: Infinity });
    assert.ok(!rendered.includes(secret));
    assert.ok(!rendered.includes("x".repeat(4_097)));
    assert.match(rendered, /\[cause\]: Error: socket closed after «redacted»/u);
    for (const message of causeMessages(failure).slice(1))
      assert.ok(Buffer.byteLength(message, "utf8") <= 4_096);
  }
  assert.deepEqual(causeMessages(outer).slice(1).map((message) => message.slice(-20)), [
    "executor-rejected",
    "x".repeat(15) + " tail",
    "closed after «redacted»".slice(-20),
  ]);
});

test("the shared Docker gateway refuses to start a gateway whose secret env its diagnostics would not redact", async () => {
  const qa = await mkdtemp(join(tmpdir(), "docker-env-guard-"));
  const commands: string[][] = [];
  const dockerCommand: typeof runDockerCommandV2 = async (args) => {
    commands.push([...args]);
    return "";
  };
  const { XAI_API_KEY: omitted, ...listed } = POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2;
  const gateway = createBuiltDockerGatewayExecutionV2({
    cell: POST_SDK_OFFLINE_GATEWAY_CELLS_V2[0]!,
    tag: "fixture-image",
    network: "fixture-network",
    qa,
    state: join(qa, "state"),
    masterKey: "fixture-master",
    failureDiagnostics: { secrets: ["fixture-master", ...Object.values(listed)] },
    dockerCommand,
  });
  try {
    await assert.rejects(
      gateway.execute({
        proxyEndpoint: "http://post-sdk-relay:4321",
        relayCapability: "fixture-relay",
        nativeRequestPredicate: nativeRequestPredicateForGroupV2(
          validateCompiledProviderConfiguration(COMPILED_PROVIDER_CONFIGURATION),
          POST_SDK_OFFLINE_GATEWAY_CELLS_V2[0].groupId,
          false,
        ),
        signal: new AbortController().signal,
        caseBinding: {} as never,
        reservation: {} as never,
      }),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes("--env XAI_API_KEY is not among the secrets") &&
        !error.message.includes(omitted),
    );
    assert.deepEqual(commands.filter((args) => args[0] === "run"), []);
  } finally {
    await gateway.close();
    await rm(qa, { recursive: true, force: true });
  }
});

test("the shared Docker gateway starts one relay sidecar and names each call's host relay to it", async () => {
  const steps: string[] = [];
  const removed: string[] = [];
  const relays: Array<Readonly<{ binding: string; upstream: string }>> = [];
  let qa: string | undefined;
  let sidecar: string | undefined;
  const dockerCommand: typeof runDockerCommandV2 = async (args, input) => {
    const [command] = args;
    if (command === "run" && args.includes("--network-alias")) {
      sidecar = args[args.indexOf("--name") + 1];
      assert.equal(args[args.indexOf("--network-alias") + 1], "post-sdk-relay");
      assert.match(readFileSync(join(qa!, "post-sdk-relay-sidecar.mjs"), "utf8"), /\/qa\/post-sdk-relay-upstream/u);
      steps.push("run sidecar");
    } else if (command === "run" && args.includes("--detach")) {
      qa = /^type=bind,src=(.+),dst=\/qa$/u.exec(args.find((arg) => arg.endsWith(",dst=/qa"))!)![1];
      steps.push("run gateway");
    } else if (command === "run") steps.push(args.includes("--rm") && args.includes("-i") ? "reclaim state" : "prepare state");
    else if (isInferenceKeyMint(args, input)) {
      steps.push("mint");
      return MINTED_KEY;
    } else if (isPublicInvoke(args, input)) {
      relays.push({
        binding: (JSON.parse(readFileSync(join(qa!, "active-call.json"), "utf8")) as { proxyEndpoint: string }).proxyEndpoint,
        upstream: readFileSync(join(qa!, "post-sdk-relay-upstream"), "utf8"),
      });
      steps.push("public request");
      return invokeReport("public response");
    } else if (isInContainerModule(args)) steps.push(input?.includes("relay listener deadline exceeded") === true ? "wait for sidecar" : "egress probe");
    else if (command === "exec") steps.push(args.includes("dist/healthcheck.js") ? "healthcheck" : "seal binding");
    else if (command === "rm") removed.push(args.at(-1)!);
    else steps.push(command === "network" ? `network ${args[1]}` : command!);
    return "";
  };
  const shared = await startSharedBuiltDockerGateway({ tag: "fixture-image", dockerCommand });
  const call = (port: number) => ({
    proxyEndpoint: `http://post-sdk-relay:${port}/post-sdk-final-fetch`,
    relayCapability: `fixture-relay-${port}`,
    nativeRequestPredicate: nativeRequestPredicateForGroupV2(COMPILED_PROVIDER_CONFIGURATION, POST_SDK_OFFLINE_GATEWAY_CELLS_V2[0]!.groupId, false),
    signal: new AbortController().signal,
    caseBinding: {} as never,
    reservation: {} as never,
  });
  const publicRequest = { path: "/v1/responses", headers: {}, body: "{}" };
  const relayCall = ["seal binding", "public request", "egress probe", "logs"];
  try {
    assert.deepEqual(steps.splice(0), ["prepare state", "network create", "run gateway", "healthcheck", "run sidecar", "network connect", "wait for sidecar"]);
    await shared.gateway({ request: () => publicRequest, assertPublicWire: () => undefined }).execute(call(4321));
    assert.deepEqual(steps.splice(0), ["mint", ...relayCall]);
    const session = await shared.session({ nextRequest: () => publicRequest, assertResponse: () => "continue" });
    await session.execute(call(4322));
    await session.execute(call(4323));
    assert.deepEqual(steps.splice(0), ["mint", ...relayCall, ...relayCall]);
    assert.deepEqual(relays, [4321, 4322, 4323].map((port) => ({
      binding: "http://post-sdk-relay:8080/post-sdk-final-fetch",
      upstream: `http://host.docker.internal:${port}/post-sdk-final-fetch`,
    })));
    assert.deepEqual(readdirSync(qa!).sort(), ["post-sdk-docker-preload.mjs", "post-sdk-relay-sidecar.mjs", "state"], "a finished call leaves neither its binding nor its upstream");
    assert.deepEqual(removed, [], "the sidecar outlives its calls");
  } finally {
    await shared.close();
  }
  assert.ok(sidecar !== undefined);
  assert.deepEqual(removed, [sidecar, sidecar.replace(/-relay$/u, "")]);
  assert.deepEqual(steps, ["network rm", "reclaim state"]);
});

test("a Docker command's output includes what reaches stdout after the CLI process has exited", async () => {
  const bin = await mkdtemp(join(tmpdir(), "post-sdk-fake-docker-"));
  const path = process.env.PATH;
  try {
    await writeFile(join(bin, "docker"), "#!/bin/sh\n(sleep 0.3; printf 'late output') &\nexit 0\n");
    await chmod(join(bin, "docker"), 0o755);
    process.env.PATH = `${bin}:${path ?? ""}`;
    assert.equal(await runDockerCommandV2(["exec", "fixture", "true"]), "late output");
    await writeFile(join(bin, "docker"), "#!/bin/sh\nprintf 'unhealthy: status 503' >&2\nexit 3\n");
    await assert.rejects(runDockerCommandV2(["exec", "fixture", "false"]), (error: unknown) =>
      error instanceof DockerCommandFailureV2 && error.exitCode === 3 && error.output === "unhealthy: status 503");
  } finally {
    process.env.PATH = path;
    await rm(bin, { recursive: true, force: true });
  }
});

test("a supplied gateway image stands in for the suite build, and teardown removes only the suite's tag", async () => {
  const bin = await mkdtemp(join(tmpdir(), "post-sdk-supplied-image-"));
  const record = join(bin, "commands.jsonl");
  const originalPath = process.env.PATH;
  const originalImage = process.env.TOKEDEX_TEST_GATEWAY_IMAGE;
  try {
    await writeFile(join(bin, "docker"),
      "#!/usr/bin/env node\n" +
      "require('node:fs').appendFileSync(" + JSON.stringify(record) + ", JSON.stringify(process.argv.slice(2)) + '\\n');\n");
    await chmod(join(bin, "docker"), 0o755);
    process.env.PATH = [bin, originalPath ?? ""].join(":");
    process.env.TOKEDEX_TEST_GATEWAY_IMAGE = "fixture-supplied:ci";
    await buildDockerSuiteImageV2();
    const suiteTag = dockerSuiteImageTag;
    assert.ok(suiteTag !== undefined && suiteTag !== "fixture-supplied:ci");
    await removeDockerSuiteImageV2();
    const commands = readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    assert.deepEqual(commands, [["tag", "fixture-supplied:ci", suiteTag], ["image", "rm", "--force", suiteTag]]);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalImage === undefined) delete process.env.TOKEDEX_TEST_GATEWAY_IMAGE;
    else process.env.TOKEDEX_TEST_GATEWAY_IMAGE = originalImage;
    await rm(bin, { recursive: true, force: true });
  }
});

test("a gateway that never passes its healthcheck fails with its logs, not a bare timeout", async () => {
  const qa = await mkdtemp(join(tmpdir(), "docker-readiness-budget-"));
  const commands: string[][] = [];
  const dockerCommand: typeof runDockerCommandV2 = async (args) => {
    commands.push([...args]);
    if (args[0] === "exec" && args.includes("dist/healthcheck.js")) throw new DockerCommandFailureV2("unhealthy: http://127.0.0.1:4000/readyz is unreachable: ECONNREFUSED\n", 1);
    if (args[0] === "inspect" && args.includes("{{.State.Running}}")) return "true\n";
    if (args[0] === "inspect") return '{"Status":"running","Running":true}';
    if (args[0] === "logs") return "still validating compiled authority";
    return "";
  };
  const gateway = createBuiltDockerGatewayExecutionV2({
    cell: POST_SDK_OFFLINE_GATEWAY_CELLS_V2[0]!,
    tag: "fixture-image",
    network: "fixture-network",
    qa,
    state: join(qa, "state"),
    masterKey: "fixture-master",
    failureDiagnostics: { secrets: ["fixture-master", ...Object.values(POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2)] },
    gateway: { readinessBudgetMs: 300 },
    dockerCommand,
  });
  // This fixture dispatches its native call before the gateway runs, so the
  // readiness failure surfaces as executor-rejected rather than before-transport.
  const { controller, caseId } = dockerControllerFixture(gateway, () => undefined, 1);
  try {
    await assert.rejects(
      controller.run({ caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal, timeoutMs: 5_000 }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, "executor-rejected");
        const cause = error.cause as Error;
        assert.match(cause.message, /gateway did not pass its healthcheck within 300 ms; last check: unhealthy: http:\/\/127\.0\.0\.1:4000\/readyz is unreachable: ECONNREFUSED/u);
        assert.match(cause.message, /gateway logs:\nstill validating compiled authority/u);
        return true;
      },
    );
    const logs = commands.findIndex((args) => args[0] === "logs");
    const removal = commands.findIndex((args) => args[0] === "rm");
    assert.ok(logs !== -1 && removal > logs, "the gateway's logs are read before it is removed");
  } finally {
    await rm(qa, { recursive: true, force: true });
  }
});

test("a gateway that exits while starting fails its readiness wait at once", async () => {
  await assert.rejects(
    waitForDockerGatewayV2({
      container: "gateway",
      signal: new AbortController().signal,
      dockerCommand: async (args) => {
        if (args[0] === "exec") throw new DockerCommandFailureV2("Error response from daemon: container is not running\n", 125);
        return "false\n";
      },
    }),
    /gateway exited before it passed its healthcheck; last check: Error response from daemon: container is not running/u,
  );
});

test("no docker exec argv carries the master key, the inference key or a request header", async () => {
  const qa = await mkdtemp(join(tmpdir(), "docker-exec-argv-"));
  const execs: string[][] = [];
  const stdins: string[] = [];
  const dockerCommand: typeof runDockerCommandV2 = async (args, input) => {
    if (args[0] === "exec") {
      execs.push([...args]);
      if (input !== undefined) stdins.push(input);
    }
    if (isInferenceKeyMint(args, input)) return MINTED_KEY;
    if (isPublicInvoke(args, input)) return invokeReport("public response");
    return args[0] === "inspect" ? '{"Status":"running"}' : "public response";
  };
  const gateway = createBuiltDockerGatewayExecutionV2(
    {
      cell: POST_SDK_OFFLINE_GATEWAY_CELLS_V2[0]!,
      tag: "fixture-image",
      network: "fixture-network",
      qa,
      state: join(qa, "state"),
      masterKey: "fixture-master",
      failureDiagnostics: { secrets: ["fixture-master", ...Object.values(POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2)] },
      dockerCommand,
    },
    {
      nextRequest: (_previous, publicKey) => ({ path: "/v1/responses", headers: { authorization: `Bearer ${publicKey}`, "x-fixture-header": "header-value" }, body: "{}" }),
      assertResponse: () => "passed",
    },
  );
  const { controller, caseId } = dockerControllerFixture(gateway, () => undefined, 1);
  try {
    assert.equal(await controller.run({ caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal, timeoutMs: 5_000 }), "passed");
    assert.equal(stdins.filter((source) => source.includes("/control/v1/inference-keys")).length, 1, "the key was minted through docker exec");
    assert.equal(stdins.filter((source) => source.includes("post-sdk-public-invoke.json")).length, 1, "and the public request sent through it");
    for (const args of execs) assert.doesNotMatch(args.join(" "), /fixture-master|fixture-inference-key|authorization|header-value/iu);
    assert.ok(stdins.some((source) => source.includes("fixture-master") && source.includes("/control/v1/inference-keys")), "the master key travels on stdin to mint");
    assert.ok(stdins.some((source) => source.includes("header-value") && source.includes("Bearer fixture-inference-key")), "and the request, with the minted key, on stdin too");
  } finally {
    await gateway.close();
    await rm(qa, { recursive: true, force: true });
  }
});

test("an answered unhealthy readiness check fails immediately instead of retrying to the budget", async () => {
  let checks = 0;
  let inspections = 0;
  await assert.rejects(waitForDockerGatewayV2({ container: "gateway", signal: new AbortController().signal, budgetMs: 250,
    dockerCommand: async (args) => {
      if (args[0] === "exec") { assert.equal(args.at(-1), "--fail-fast"); checks++; throw new DockerCommandFailureV2("unhealthy: readiness status 503\n", 3); }
      inspections++; return "true";
    },
  }), /gateway failed its readiness check: unhealthy: readiness status 503/u);
  assert.equal(checks, 1);
  assert.equal(inspections, 0);
});

test("each Docker gateway mints one inference key that every public turn carries and its diagnostics redact", async () => {
  const qa = await mkdtemp(join(tmpdir(), "docker-inference-key-"));
  const events: string[] = [];
  let mints = 0;
  const dockerCommand: typeof runDockerCommandV2 = async (args, input) => {
    if (args.includes("dist/healthcheck.js")) events.push("ready");
    if (isInferenceKeyMint(args, input)) {
      mints += 1;
      events.push(`mint ${mints}`);
      return `${MINTED_KEY}-${mints}`;
    }
    if (isPublicInvoke(args, input)) {
      events.push(`public ${/Bearer (fixture-inference-key-\d)/u.exec(input ?? "")?.[1] ?? "without the minted key"}`);
      return invokeReport("public response");
    }
    return args[0] === "inspect" ? '{"Status":"running"}' : "";
  };
  const keys: string[] = [];
  const secrets = ["fixture-master", ...Object.values(POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2)];
  const session = createBuiltDockerGatewayExecutionV2(
    { cell: POST_SDK_OFFLINE_GATEWAY_CELLS_V2[0]!, tag: "fixture-image", network: "fixture-network", qa, state: join(qa, "state"), masterKey: "fixture-master", failureDiagnostics: { secrets }, dockerCommand },
    {
      nextRequest: (_previous, publicKey) => {
        keys.push(publicKey);
        return { path: "/v1/responses", headers: { authorization: `Bearer ${publicKey}` }, body: "{}" };
      },
      assertResponse: () => (keys.length === 3 ? "passed" : "continue"),
    },
  );
  const { controller, caseId } = dockerControllerFixture(session, () => undefined);
  // Without retained diagnostics, a finished call removes its gateway, so the next call starts a new one.
  const oneRequest = createBuiltDockerGatewayExecutionV2(
    { cell: POST_SDK_OFFLINE_GATEWAY_CELLS_V2[0]!, tag: "fixture-image", network: "fixture-network", qa, state: join(qa, "state"), masterKey: "fixture-master", dockerCommand },
    { nextRequest: (_previous, publicKey) => ({ path: "/v1/responses", headers: { authorization: `Bearer ${publicKey}` }, body: "{}" }), assertResponse: () => "passed" },
  );
  const execute = () => oneRequest.execute({
    proxyEndpoint: "http://post-sdk-relay:4321",
    relayCapability: "fixture-relay",
    nativeRequestPredicate: nativeRequestPredicateForGroupV2(COMPILED_PROVIDER_CONFIGURATION, POST_SDK_OFFLINE_GATEWAY_CELLS_V2[0]!.groupId, false),
    signal: new AbortController().signal,
    caseBinding: {} as never,
    reservation: {} as never,
  });
  try {
    for (const callNumber of [1, 2, 3]) await controller.run({ caseId, callNumber, validateRequest: () => undefined, signal: new AbortController().signal, timeoutMs: 5_000 });
    assert.deepEqual(keys, [`${MINTED_KEY}-1`, `${MINTED_KEY}-1`, `${MINTED_KEY}-1`], "a retained gateway keeps the key minted for it");
    const failure = await session.failure(new Error(`late failure near ${MINTED_KEY}-1`));
    assert.doesNotMatch(failure.message, /fixture-inference-key/u);
    assert.match(failure.message, /late failure near «redacted»/u);
    await execute();
    await execute();
    assert.deepEqual(events, [
      "ready", "mint 1", "public fixture-inference-key-1", "public fixture-inference-key-1", "public fixture-inference-key-1",
      "ready", "mint 2", "public fixture-inference-key-2",
      "ready", "mint 3", "public fixture-inference-key-3",
    ], "each new gateway is ready, then minted for, then called");
  } finally {
    await session.close();
    await oneRequest.close();
    await rm(qa, { recursive: true, force: true });
  }
});
