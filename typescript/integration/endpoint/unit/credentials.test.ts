import assert from "node:assert/strict";
import { test } from "vitest";
import { EndpointIntegrationError } from "../errors.ts";
import { integrationRunId } from "../report/run-id.ts";
import {
  credentialVariable,
  defaultCredentialVariable,
  resolveApiKey,
} from "../run/credentials.ts";
import { managedStirrupPlan } from "../run/stirrup-env.ts";
import { targetFromEnvironment } from "../run/target.ts";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EndpointIntegrationRun } from "../run/run.ts";
import { TARGET_CAPABILITIES } from "../targets/capabilities.ts";
import { readClientPins } from "../clients/pins.ts";

const DEVELOPER_KEY = `aar_dev_np.devh_${"a".repeat(32)}.${"B".repeat(43)}`;

test("internal run ids cannot escape the artifact directory", () => {
  assert.throws(
    () => integrationRunId({ AA_ROUTER_INTEGRATION_RUN_ID: ".." }),
    /unsafe/u,
  );
  assert.throws(
    () => integrationRunId({ AA_ROUTER_INTEGRATION_RUN_ID: "." }),
    /unsafe/u,
  );
  assert.equal(
    integrationRunId({ AA_ROUTER_INTEGRATION_RUN_ID: "review-2026.09.01" }),
    "review-2026.09.01",
  );
  assert.match(
    integrationRunId({
      AA_ROUTER_INTEGRATION_BASE_URL: "http://127.0.0.1:8787",
    }),
    /^endpoint-/u,
  );
});

test("Vitest honors a supplied run id but refuses to reuse its directory", async () => {
  const { spawnSync } = await import("node:child_process");
  const home = await mkdtemp(join(tmpdir(), "endpoint-invocation-home-"));
  try {
    // Exercise the config's invocation boundary in a fresh process so supplied
    // environment state cannot leak into other endpoint tests.
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `
          import assert from "node:assert/strict";
          import { mkdir, mkdtemp, rm } from "node:fs/promises";
          import { basename, join } from "node:path";
          import { captureEndpointInvocation } from ${JSON.stringify(new URL("../config/invocation.ts", import.meta.url).href)};
          import { ARTIFACT_ROOT } from ${JSON.stringify(new URL("../config/paths.ts", import.meta.url).href)};
          await mkdir(ARTIFACT_ROOT, { recursive: true });
          const directory = await mkdtemp(join(ARTIFACT_ROOT, "invocation-unit-"));
          try {
            await rm(directory, { recursive: true });
            const supplied = basename(directory);
            process.env.AA_ROUTER_INTEGRATION_RUN_ID = supplied;
            captureEndpointInvocation("synthetic-name-filter");
            assert.equal(process.env.AA_ROUTER_INTEGRATION_RUN_ID, supplied);
            assert.equal(process.env.AA_ROUTER_INTEGRATION_NAME_FILTER, "synthetic-name-filter");
            await mkdir(directory);
            assert.throws(() => captureEndpointInvocation(undefined), /already exists/u);
          } finally {
            await rm(directory, { recursive: true, force: true });
          }
        `,
      ],
      { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home } },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("credential configuration names an environment variable and never accepts a direct key", async () => {
  const target = {
    baseUrl: "https://provider.example/v1",
    kind: "provider-native",
    label: "provider.example",
    protocol: "chat-completions",
    source: "configured",
  };
  assert.equal(
    await resolveApiKey(
      {
        AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR: "CUSTOM_PROVIDER_KEY",
        CUSTOM_PROVIDER_KEY: "sk-generic-provider-key",
        FIXTURE_API_KEY: "fixture-unused-key",
      },
      target,
    ),
    "sk-generic-provider-key",
  );
  assert.equal(
    credentialVariable(
      {
        AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR: "CUSTOM_PROVIDER_KEY",
      },
      target,
    ),
    "CUSTOM_PROVIDER_KEY",
  );
  await assert.rejects(
    () =>
      resolveApiKey(
        {
          AA_ROUTER_INTEGRATION_API_KEY: "must-not-be-read",
        },
        {
          baseUrl: "https://gateway.example.com/v1",
          kind: "provider-native",
          label: "gateway.example.com",
        },
      ),
    /AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR/u,
  );
  await assert.rejects(
    () =>
      resolveApiKey(
        {
          AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR: "not-a-variable-name!",
        },
        target,
      ),
    /must name one environment variable/u,
  );
  await assert.rejects(
    () =>
      resolveApiKey(
        {
          AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR: "CUSTOM_PROVIDER_KEY",
        },
        target,
      ),
    /CUSTOM_PROVIDER_KEY is not set/u,
  );
  await assert.rejects(
    () =>
      resolveApiKey(
        {
          AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR: "CUSTOM_PROVIDER_KEY",
          CUSTOM_PROVIDER_KEY: "invalid\nkey",
        },
        target,
      ),
    EndpointIntegrationError,
  );
  await assert.rejects(
    () =>
      resolveApiKey(
        {
          AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR: "CUSTOM_PROVIDER_KEY",
          CUSTOM_PROVIDER_KEY: '"',
        },
        target,
      ),
    EndpointIntegrationError,
  );
  await assert.rejects(
    () =>
      resolveApiKey(
        {
          AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR: "CUSTOM_PROVIDER_KEY",
          CUSTOM_PROVIDER_KEY: "a",
        },
        target,
      ),
    EndpointIntegrationError,
  );
  await assert.rejects(
    () => resolveApiKey({ FIXTURE_API_KEY: "fixture-unused-key" }, target),
    /AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR/u,
  );
});

test("known endpoints use their conventional credential variables by default", async () => {
  const targets = [
    {
      credential: DEVELOPER_KEY,
      name: "AA_ROUTER_API_KEY_PREVIEW",
      target: {
        baseUrl: "https://router.example.invalid/api",
        expectedReleaseEnvironment: "nonprod",
        kind: "router",
        label: "synthetic-nonprod-router",
        protocol: "router",
        source: "reviewed-nonprod",
      },
    },
    {
      credential: "sk-openai-default",
      name: "OPENAI_API_KEY",
      target: {
        baseUrl: "https://api.openai.com/v1",
        kind: "provider-native",
        label: "api.openai.com",
        protocol: "responses",
        source: "configured",
      },
    },
    {
      credential: "sk-anthropic-default",
      name: "ANTHROPIC_API_KEY",
      target: {
        baseUrl: "https://api.anthropic.com",
        kind: "provider-native",
        label: "api.anthropic.com",
        protocol: "messages",
        source: "configured",
      },
    },
  ];
  for (const { credential, name, target } of targets) {
    assert.equal(defaultCredentialVariable(target), name);
    assert.equal(
      await resolveApiKey({ [name]: credential }, target),
      credential,
    );
  }
  const customTarget = {
    baseUrl: "https://gateway.example.com/v1",
    kind: "provider-native",
    label: "gateway.example.com",
  };
  assert.equal(defaultCredentialVariable(customTarget), undefined);
  await assert.rejects(
    () => resolveApiKey({ OPENAI_API_KEY: "must-not-leak" }, customTarget),
    /AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR/u,
  );
  const impersonatingRouter = targetFromEnvironment({
    AA_ROUTER_INTEGRATION_BASE_URL: "https://synthetic-nonprod-router",
  });
  assert.equal(defaultCredentialVariable(impersonatingRouter), undefined);
  await assert.rejects(
    () =>
      resolveApiKey(
        { AA_ROUTER_API_KEY_PREVIEW: "must-not-be-forwarded" },
        impersonatingRouter,
      ),
    /AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR/u,
  );
});

test("managed Stirrup uses the locked uv project and an ignored environment", () => {
  const plan = managedStirrupPlan({
    AA_ROUTER_API_KEY_FILE: "/unsupported/legacy/router-key",
    AA_ROUTER_API_KEY_PREVIEW: "router-secret",
    AA_ROUTER_INTEGRATION_API_KEY: "unsupported-legacy-secret",
    AA_ROUTER_INTEGRATION_API_KEY_FILE: "/unsupported/legacy/key",
    AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR: "CUSTOM_PROVIDER_KEY",
    ANTHROPIC_API_KEY: "anthropic-secret",
    CUSTOM_PROVIDER_KEY: "custom-secret",
    OPENAI_API_KEY: "openai-secret",
    FIXTURE_API_KEY: "fixture-ambient-key",
    UV_BIN: "test-uv",
  });
  const sanitizedEnvironment: NodeJS.ProcessEnv = plan.environment;
  assert.equal(plan.command, "test-uv");
  assert.deepEqual(plan.args.slice(0, 2), ["sync", "--locked"]);
  assert.ok(plan.args.includes("--project"));
  assert.match(sanitizedEnvironment.UV_PROJECT_ENVIRONMENT ?? "", /\.local/u);
  assert.match(plan.python, /integration\/endpoint\/\.local\/python\//u);
  assert.equal(sanitizedEnvironment.UV_NO_PROGRESS, "1");
  assert.equal(
    sanitizedEnvironment.AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR,
    undefined,
  );
  assert.equal(sanitizedEnvironment.AA_ROUTER_INTEGRATION_API_KEY, undefined);
  assert.equal(
    sanitizedEnvironment.AA_ROUTER_INTEGRATION_API_KEY_FILE,
    undefined,
  );
  assert.equal(sanitizedEnvironment.AA_ROUTER_API_KEY_FILE, undefined);
  assert.equal(sanitizedEnvironment.AA_ROUTER_API_KEY_PREVIEW, undefined);
  assert.equal(sanitizedEnvironment.ANTHROPIC_API_KEY, undefined);
  assert.equal(sanitizedEnvironment.CUSTOM_PROVIDER_KEY, undefined);
  assert.equal(sanitizedEnvironment.OPENAI_API_KEY, undefined);
  assert.equal(sanitizedEnvironment.FIXTURE_API_KEY, undefined);
});

test("a run redacts the provider keys in its environment alongside its own key", () => {
  const root = "/nonexistent-run-root";
  const run = new EndpointIntegrationRun({
    continuationCustody: "embedded",
    continuationHttpBoundary: "authenticated-entrypoint",
    apiKey: "fixture-key",
    environment: { OPENAI_API_KEY: "provider-key-value", PATH: "/bin" },
    context: {
      apiKey: "fixture-key",
      baseUrl: "http://127.0.0.1",
      contextWindow: 4096,
      requestHeaders: {},
      temporaryRoot: root,
      codexBin: "unused",
      claudeBin: "unused",
      copilotBin: "unused",
      stirrupPython: "unused",
    },
    harnessCommit: "a".repeat(40),
    runDirectory: root,
    runId: "secrets-fixture",
    temporaryRoot: root,
    preflight: {
      availableSlugs: new Set(),
      contextWindows: new Map(),
      providerScopes: new Map(),
      checks: [],
      errors: [],
      raw: { models: { status: 0, headers: {}, responseText: "{}" } },
    },
    target: {
      apiKeyEnv: "EXPLICIT_TARGET_KEY",
      baseUrl: "http://127.0.0.1",
      kind: "router",
      protocol: "router",
      label: "fixture",
      loopback: true,
      source: "configured",
      capabilities: TARGET_CAPABILITIES.worker,
      gatewayVariant: "worker",
    },
  });
  assert.deepEqual(run.secrets, ["fixture-key", "provider-key-value"]);
});

test("Stirrup preparation strips an explicitly supplied target credential before uv", async () => {
  const root = await mkdtemp(join(tmpdir(), "aa-stirrup-env-"));
  const capture = join(root, "capture.json");
  const uv = join(root, "uv-fixture");
  try {
    await writeFile(
      uv,
      `#!${process.execPath}
require("node:fs").writeFileSync(process.env.CAPTURE_PATH, JSON.stringify({credentialPresent: Object.hasOwn(process.env, "EXPLICIT_TARGET_KEY")}));
process.exit(23);
`,
      { mode: 0o700 },
    );
    const run = new EndpointIntegrationRun({
      continuationCustody: "embedded",
      continuationHttpBoundary: "authenticated-entrypoint",
      apiKey: "fixture-key",
      environment: {
        UV_BIN: uv,
        CAPTURE_PATH: capture,
        EXPLICIT_TARGET_KEY: "placeholder",
      },
      context: {
        apiKey: "fixture-key",
        baseUrl: "http://127.0.0.1",
        contextWindow: 4096,
        requestHeaders: {},
        temporaryRoot: root,
        codexBin: "unused",
        claudeBin: "unused",
        copilotBin: "unused",
        stirrupPython: "unused",
      },
      harnessCommit: "a".repeat(40),
      runDirectory: root,
      runId: "credential-fixture",
      temporaryRoot: root,
      preflight: {
        availableSlugs: new Set(),
        contextWindows: new Map(),
        providerScopes: new Map(),
        checks: [],
        errors: [],
        raw: { models: { status: 0, headers: {}, responseText: "{}" } },
      },
      target: {
        apiKeyEnv: "EXPLICIT_TARGET_KEY",
        baseUrl: "http://127.0.0.1",
        kind: "router",
        protocol: "router",
        label: "fixture",
        loopback: true,
        source: "configured",
        capabilities: TARGET_CAPABILITIES.worker,
        gatewayVariant: "worker",
      },
    });
    // The local stub exits before any environment installation or client launch.
    await assert.rejects(run.ensureClient("stirrup"), /exit 23/u);
    assert.deepEqual(JSON.parse(await readFile(capture, "utf8")), {
      credentialPresent: false,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("direct live client preparation requires pins while replay remains opt-in", async () => {
  const pin = (await readClientPins()).codex!;
  const root = await mkdtemp(join(tmpdir(), "aa-client-pins-"));
  const cli = join(root, "codex-fixture");
  try {
    for (const [replay, flag, matching] of [
      [false, undefined, false],
      [false, "0", false],
      [false, undefined, true],
      [true, undefined, false],
      [true, "1", false],
    ] as const) {
      await writeFile(
        cli,
        `#!${process.execPath}\nconsole.log("codex-cli ${matching ? pin.version : "9.9.9"}");\n`,
        { mode: 0o700 },
      );
      const run = new EndpointIntegrationRun({
        continuationCustody: "embedded",
        continuationHttpBoundary: "authenticated-entrypoint",
        apiKey: "placeholder",
        environment: {
          ...(replay
            ? { AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY: "mocked-replay-v1" }
            : {}),
          ...(flag === undefined
            ? {}
            : { AA_ROUTER_INTEGRATION_ENFORCE_CLIENT_PINS: flag }),
        },
        context: {
          apiKey: "placeholder",
          baseUrl: "http://127.0.0.1",
          contextWindow: 4096,
          requestHeaders: {},
          temporaryRoot: root,
          codexBin: cli,
          claudeBin: "unused",
          copilotBin: "unused",
          stirrupPython: "unused",
        },
        harnessCommit: "a".repeat(40),
        runDirectory: root,
        runId: "pin-fixture",
        temporaryRoot: root,
        preflight: {
          availableSlugs: new Set(),
          contextWindows: new Map(),
          providerScopes: new Map(),
          checks: [],
          errors: [],
          raw: { models: { status: 0, headers: {}, responseText: "{}" } },
        },
        target: {
          baseUrl: "http://127.0.0.1",
          kind: "router",
          protocol: "router",
          label: "fixture",
          loopback: true,
          source: "configured",
          capabilities: TARGET_CAPABILITIES.worker,
          gatewayVariant: "worker",
        },
      });
      if (!matching && (!replay || flag === "1")) {
        await assert.rejects(
          run.ensureClient("codex-cli"),
          (error: unknown) =>
            error instanceof Error &&
            error.message.includes(
              `codex: found "codex-cli 9.9.9", pinned ${pin.package}@${pin.version}`,
            ),
        );
      } else {
        assert.equal(
          (await run.ensureClient("codex-cli"))?.codex,
          `codex-cli ${matching ? pin.version : "9.9.9"}`,
        );
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
