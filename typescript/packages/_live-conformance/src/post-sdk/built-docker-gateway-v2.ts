import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  redactKnownSecrets,
  type ExternalGatewayExecutionV2,
} from "./external-gateway-executor-v2.js";
import { createExternalGatewayPreloadV2 } from "./external-gateway-preload-v2.js";
import { bundleInContainerModuleV2, inContainerModuleV2, runInContainerModuleV2 } from "./in-container-module-v2.js";
import type { MintInferenceKeyInput } from "../in-container/mint-inference-key.js";
import type { PublicInvokeInput, PublicInvokeReport } from "../in-container/public-invoke.js";
import {
  POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2,
  syntheticCredentialDigestForPredicateV2,
  POST_SDK_SYNTHETIC_PROVIDER_KEY_DOCKER_ARGS_V2,
  publicRequestForGatewayCellV2,
  type GatewayCellFixtureV2,
  type GatewaySessionV2,
} from "./gateway-cell-fixtures-v2.js";
import { assertPublicGatewayResponseV2 } from "./public-response-v2.js";
import type { PublicGatewayResponseCellV2 } from "./public-response-v2.js";

const repositoryRoot = dirname(fileURLToPath(new URL("../../../../../package.json", import.meta.url)));

function dockerCliEnvironment(): NodeJS.ProcessEnv {
  const names = [
    "PATH", "HOME", "USERPROFILE", "TMPDIR", "XDG_RUNTIME_DIR", "SSH_AUTH_SOCK",
    "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_TLS_VERIFY",
    "DOCKER_CERT_PATH", "DOCKER_API_VERSION",
  ] as const;
  return Object.fromEntries(names.flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
}

let resourceSequence = 0;

/**
 * A process-unique suffix for a Docker resource name. `Date.now()` alone is
 * only millisecond-resolution, so concurrent cells creating a container or a
 * network in the same tick would collide on the name and one would fail to
 * create. The timestamp is kept for readability when reading `docker ps`.
 */
export function postSdkResourceIdV2(): string {
  resourceSequence += 1;
  return `${process.pid}-${Date.now()}-${resourceSequence}`;
}

/** A failed Docker command. Its output stays off the message, which reaches CI logs unredacted by callers. */
export class DockerCommandFailureV2 extends Error {
  constructor(readonly output: string, readonly exitCode: number | null) {
    super("built Docker gateway command failed");
  }
}

export async function runDockerCommandV2(args: readonly string[], input?: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new Error("built Docker gateway execution cancelled");
  const child = spawn("docker", args, { cwd: repositoryRoot, env: dockerCliEnvironment(), stdio: ["pipe", "pipe", "pipe"] });
  let output = "";
  let cancelled = false;
  let forceStop: ReturnType<typeof setTimeout> | undefined;
  const abort = () => {
    cancelled = true;
    if (child.exitCode === null) child.kill("SIGTERM");
    forceStop = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    }, 1_000);
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { output += chunk; });
    child.stderr.on("data", (chunk: string) => { output += chunk; });
    child.stdin.end(input);
    const outcome = await new Promise<Readonly<{ code: number | null; spawnError: boolean }>>((resolve) => {
      child.once("close", (code) => resolve({ code, spawnError: false }));
      child.once("error", () => resolve({ code: null, spawnError: true }));
    });
    if (cancelled || signal?.aborted) throw new Error("built Docker gateway execution cancelled");
    if (outcome.spawnError || outcome.code !== 0) throw new DockerCommandFailureV2(output, outcome.code);
    return output;
  } finally {
    if (forceStop !== undefined) clearTimeout(forceStop);
    signal?.removeEventListener("abort", abort);
    if (child.exitCode === null && cancelled) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
  }
}

/** Remove both child containers; a failed removal makes a shared relay suite unsafe to reuse. */
export async function cleanupDockerChildrenV2(input: Readonly<{
  container: string | undefined;
  sidecar: string | undefined;
  onFailure?: () => void;
  dockerCommand?: typeof runDockerCommandV2;
}>): Promise<void> {
  const dockerCommand = input.dockerCommand ?? runDockerCommandV2;
  const errors: unknown[] = [];
  for (const name of [input.container, input.sidecar]) {
    if (name === undefined) continue;
    try { await dockerCommand(["rm", "--force", name]); }
    catch (error) { errors.push(error); }
  }
  if (errors.length > 0) {
    input.onFailure?.();
    throw errors[0];
  }
}

const DOCKER_FAILURE_SECTION_LIMIT = 4_096;

function dockerFailureSection(
  text: string,
  secrets: ReadonlyArray<string>,
): string {
  const bytes = Buffer.from(redactKnownSecrets(text, secrets), "utf8");
  let start = Math.max(0, bytes.length - DOCKER_FAILURE_SECTION_LIMIT);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString("utf8");
}

const collectedDockerFailures = new WeakMap<object, string>();
const decoratedDockerFailures = new WeakSet<Error>();
const DOCKER_FAILURE_CAUSE_DEPTH = 8;

/** A copy of an error's cause chain that a reporter printing `[cause]` can show safely. */
function redactedCauseChain(error: unknown, secrets: ReadonlyArray<string>, depth = 0): Error | undefined {
  if (error === undefined || depth >= DOCKER_FAILURE_CAUSE_DEPTH) return undefined;
  // A decorated failure repeats its diagnostics in its message, and its cause is already redacted.
  if (error instanceof Error && decoratedDockerFailures.has(error)) return error.cause as Error | undefined;
  const cause = error instanceof Error ? redactedCauseChain(error.cause, secrets, depth + 1) : undefined;
  return new Error(
    dockerFailureSection(error instanceof Error ? error.message : String(error), secrets),
    cause === undefined ? undefined : { cause },
  );
}

/**
 * Collect once before cleanup. A later failure whose cause chain reaches this
 * error, such as the controller's closed rejection, carries the same
 * diagnostics in its message, which is the part the TAP reporter prints.
 */
export async function dockerFailureErrorV2(
  input: Parameters<typeof dockerFailureDiagnosticsV2>[0],
): Promise<Error> {
  if (input.error instanceof Error && decoratedDockerFailures.has(input.error)) return input.error;
  let current = input.error;
  let diagnostics: string | undefined;
  const visited = new Set<object>();
  while (current instanceof Error && !visited.has(current)) {
    visited.add(current);
    diagnostics = collectedDockerFailures.get(current);
    if (diagnostics !== undefined) break;
    current = current.cause;
  }
  if (diagnostics === undefined) {
    diagnostics = await dockerFailureDiagnosticsV2({
      ...input,
      error: new Error("Docker cell failed", {
        cause:
          input.error instanceof Error
            ? (input.error.cause ?? input.error)
            : input.error,
      }),
    });
  }
  const prefix = dockerFailureSection(
    input.error instanceof Error ? input.error.message : String(input.error),
    input.secrets,
  );
  const error = new Error(`${prefix}\n${diagnostics}`, { cause: redactedCauseChain(input.error, input.secrets) });
  collectedDockerFailures.set(error, diagnostics);
  decoratedDockerFailures.add(error);
  if (input.error instanceof Error)
    collectedDockerFailures.set(input.error, diagnostics);
  return error;
}

export async function runDockerCellWithDiagnosticsV2<T>(input: Readonly<{
  run: () => Promise<T>;
  cleanup: () => Promise<void>;
  failure: (error: unknown) => Promise<Error>;
}>): Promise<T> {
  let failure: Error | undefined;
  try {
    return await input.run();
  } catch (error) {
    failure = await input.failure(error);
    throw failure;
  } finally {
    try {
      await input.cleanup();
    } catch (error) {
      throw failure ?? await input.failure(error);
    }
  }
}

/**
 * Why a Docker cell failed: the gateway's own error and each child container's
 * state and log tail, read before cleanup removes them. Every section is
 * redacted and bounded, because it goes into the CI log.
 * Only for cells whose secrets are synthetic: the caller supplies `secrets`, and
 * `gateway=` repeats the executor's error verbatim, including a failed command line
 * with its headers and body, so a live caller would have to pass every real secret.
 */
export async function dockerFailureDiagnosticsV2(
  input: Readonly<{
    error: unknown;
    /** Each child container by role; a role the cell has but never started is `undefined`. */
    children: Readonly<Record<string, string | undefined>>;
    secrets: ReadonlyArray<string>;
    dockerCommand?: typeof runDockerCommandV2;
  }>,
): Promise<string> {
  const dockerCommand = input.dockerCommand ?? runDockerCommandV2;
  const section = (text: string) => dockerFailureSection(text, input.secrets);
  const message = (error: unknown) =>
    error instanceof Error ? error.message : String(error);
  const cause = input.error instanceof Error ? input.error.cause : undefined;
  const sections = cause === undefined ? [] : [`gateway=${section(message(cause))}`];
  for (const [role, name] of Object.entries(input.children)) {
    if (name === undefined) {
      sections.push(`${role}: not started`);
      continue;
    }
    for (const [label, args] of [
      ["state", ["inspect", "--format", "{{json .State}}", name]],
      ["logs", ["logs", "--timestamps", name]],
    ] as const) {
      let text: string;
      try {
        text = await dockerCommand(args);
      } catch (error) {
        text = `unavailable: ${message(error)}`;
      }
      sections.push(`${role} ${label}:\n${section(text)}`);
    }
  }
  return sections.join("\n");
}

const SECRET_ENV_NAME_PART =
  /^(?:(?:API)?KEYS?|TOKENS?|SECRETS?|PASSWORDS?|PASSWD|CREDENTIALS?|AUTH)$/iu;
const DOCKER_RUN_BOOLEAN_SHORTHANDS = new Set(["d", "i", "t", "P"]);
const DOCKER_RUN_VALUE_SHORTHANDS = new Set(["a", "c", "e", "h", "l", "m", "p", "u", "v", "w"]);

/** Every environment entry a `docker run` argument list sets, in each spelling the Docker CLI accepts. */
function dockerRunEnvEntries(args: readonly string[]): string[] {
  const entries: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--env-file" || arg.startsWith("--env-file=")) {
      throw new Error("--env-file values cannot be checked against the secrets its failure diagnostics redact");
    }
    if (arg === "--env") {
      entries.push(args[index + 1] ?? "");
      index += 1;
      continue;
    }
    if (arg.startsWith("--env=")) {
      entries.push(arg.slice("--env=".length));
      continue;
    }
    if (!/^-[^-]/u.test(arg)) continue;
    for (let position = 1; position < arg.length; position += 1) {
      const shorthand = arg[position]!;
      if (DOCKER_RUN_BOOLEAN_SHORTHANDS.has(shorthand)) continue;
      if (!DOCKER_RUN_VALUE_SHORTHANDS.has(shorthand)) break;
      const attached = arg.slice(position + 1).replace(/^=/u, "");
      if (attached.length === 0) index += 1;
      if (shorthand === "e") entries.push(attached.length > 0 ? attached : args[index] ?? "");
      break;
    }
  }
  return entries;
}

/**
 * Refuses a `docker run` that sets a secret-named variable to a value its
 * failure diagnostics would not redact. A bare `NAME` copies the value from the
 * Docker CLI's own environment and an env file is never read here, so neither
 * can be checked against the list and both fail closed.
 */
export function assertEnvSecretsRedactedV2(args: readonly string[], secrets: ReadonlyArray<string>): void {
  for (const entry of dockerRunEnvEntries(args)) {
    const separator = entry.indexOf("=");
    const name = separator === -1 ? entry : entry.slice(0, separator);
    if (!name.split(/[^A-Za-z0-9]+/u).some((part) => SECRET_ENV_NAME_PART.test(part))) continue;
    if (separator === -1) {
      throw new Error(`--env ${name} passes through a value its failure diagnostics cannot redact`);
    }
    if (!secrets.includes(entry.slice(separator + 1))) {
      throw new Error(`--env ${name} is not among the secrets its failure diagnostics redact`);
    }
  }
}

export async function buildDockerGatewayImageV2(tag: string): Promise<void> {
  const dockerfile = await readFile(join(repositoryRoot, "docker/gateway.Dockerfile"), "utf8");
  await runDockerCommandV2(["buildx", "build", "--load", "--progress=plain", "-f", "-", "-t", tag, "."], dockerfile.replace(/^# syntax=.*\r?\n/, ""));
}

/** Give only the disposable state mount to the image's gateway user. */
export async function prepareDockerStateV2(input: Readonly<{
  tag: string;
  state: string;
  dockerCommand?: typeof runDockerCommandV2;
}>): Promise<void> {
  const dockerCommand = input.dockerCommand ?? runDockerCommandV2;
  await dockerCommand([
    "run", "--rm", "--network", "none", "--user", "0:0",
    "--mount", `type=bind,src=${input.state},dst=/state`,
    "--entrypoint", "sh", input.tag, "-c", "chown node:node /state && chmod 700 /state",
  ]);
}

/** Give the image's unprivileged gateway user sole access to a published call binding. */
export async function sealDockerCallBindingV2(
  container: string,
  signal?: AbortSignal,
  dockerCommand = runDockerCommandV2,
): Promise<void> {
  await dockerCommand(
    [
      "exec",
      "--user",
      "0:0",
      container,
      "sh",
      "-c",
      "chown node:node /qa/active-call.json && chmod 600 /qa/active-call.json",
    ],
    undefined,
    signal,
  );
}

/**
 * The production image writes its bind-mounted state as its unprivileged
 * `node` user. On Linux CI that UID differs from the host runner, so reclaim
 * only the test-owned state mount through an isolated root helper rather than
 * weakening the image's auth-directory permissions.
 */
export async function reclaimDockerStateV2(input: Readonly<{
  tag: string;
  state: string;
  dockerCommand?: typeof runDockerCommandV2;
}>): Promise<void> {
  const dockerCommand = input.dockerCommand ?? runDockerCommandV2;
  await dockerCommand([
    "run",
    "--rm",
    "-i",
    "--name",
    `tokedex-post-sdk-state-${postSdkResourceIdV2()}`,
    "--network",
    "none",
    "--user",
    "0:0",
    "--mount",
    `type=bind,src=${dirname(input.state)},dst=/qa`,
    "--entrypoint",
    "node",
    input.tag,
    "--input-type=module",
    "-",
  ], await bundleInContainerModuleV2(inContainerModuleV2("state-file"), { operation: "remove", path: "/qa/state" }));
}

/**
 * The port the relay sidecar listens on, and so the port the gateway reaches
 * `post-sdk-relay` on. It is not the host proxy's port: that comes from the
 * ephemeral range, and on a user-defined network Docker's embedded DNS already
 * listens on 127.0.0.11 at ephemeral ports inside every container, so a
 * wildcard bind on the same number can fail with EADDRINUSE. A fixed port
 * below that range cannot collide.
 */
export const POST_SDK_RELAY_LISTEN_PORT_V2 = 8080;

/** The proxy endpoint as the gateway sees it: the sidecar's port, not the host proxy's. */
export function dockerRelayEndpointV2(proxyEndpoint: string): string {
  const url = new URL(proxyEndpoint);
  url.port = String(POST_SDK_RELAY_LISTEN_PORT_V2);
  return url.href;
}

/** Waits, from inside the gateway container, until the relay sidecar accepts connections at `post-sdk-relay`. */
export async function waitForRelaySidecarV2(
  container: string,
  port: number,
  signal: AbortSignal,
  deadlineMs: number | undefined,
  dockerCommand = runDockerCommandV2,
): Promise<void> {
  const boundedSignal = deadlineMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
  try {
    await runInContainerModuleV2({
      container, module: inContainerModuleV2("relay-listener"),
      input: { host: "post-sdk-relay", port, ...(deadlineMs === undefined ? {} : { deadlineMs }) }, signal: boundedSignal, dockerCommand,
    });
  } catch {
    if (signal.aborted) throw new Error("built Docker gateway execution cancelled");
    throw new Error("sealed Docker relay sidecar did not become ready");
  }
}

const ACTIVE_CALL_BINDING = "active-call.json";
const PENDING_CALL_BINDING = "active-call.next.json";

/**
 * Publishes a call's binding at the gateway's `/qa/active-call.json`. The
 * runner renames a file of its own over the previous call's, which the image's
 * `node` user owns at 0600 and the runner cannot overwrite on Linux CI, then
 * gives that user sole access to it.
 */
export async function publishDockerCallBindingV2(input: Readonly<{
  qa: string;
  container: string;
  binding: string;
  signal: AbortSignal;
  dockerCommand?: typeof runDockerCommandV2;
}>): Promise<void> {
  const pending = join(input.qa, PENDING_CALL_BINDING);
  await writeFile(pending, input.binding, { mode: 0o600 });
  await rename(pending, join(input.qa, ACTIVE_CALL_BINDING));
  await sealDockerCallBindingV2(input.container, input.signal, input.dockerCommand ?? runDockerCommandV2);
}

/** Removes a call's binding, published or still pending, and returns the removals that failed. */
export async function removeDockerCallBindingV2(qa: string): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const name of [ACTIVE_CALL_BINDING, PENDING_CALL_BINDING]) {
    try { await rm(join(qa, name), { force: true }); }
    catch (error) { errors.push(error); }
  }
  return errors;
}

const RELAY_UPSTREAM = "post-sdk-relay-upstream";

/** The host relay as a sidecar reaches it, from the endpoint the controller advertises to the gateway. */
function relaySidecarUpstream(proxyEndpoint: string): string {
  return proxyEndpoint.replace("post-sdk-relay", "host.docker.internal");
}

/**
 * Names a call's host relay to a sidecar that serves every call of its
 * gateway. Unlike the call binding, the file is not handed to the gateway's
 * user: it holds only the address a one-call sidecar's module holds, and the
 * sidecar reads it as it reads that module.
 */
export async function publishDockerRelayUpstreamV2(qa: string, proxyEndpoint: string): Promise<void> {
  await writeFile(join(qa, RELAY_UPSTREAM), relaySidecarUpstream(proxyEndpoint));
}

/** Withdraws a call's host relay, so that the sidecar forwards nothing until the next call names its own. */
export async function removeDockerRelayUpstreamV2(qa: string): Promise<void> {
  await rm(join(qa, RELAY_UPSTREAM), { force: true });
}

/** Test-only controls of a relay sidecar's listener and of the wait for it. */
export type RelaySidecarLifecycleV2 = Readonly<{
  readonly listenDelayMs?: number;
  readonly neverListen?: boolean;
  readonly readinessDeadlineMs?: number;
  readonly onReadinessWait?: () => void;
}>;

/**
 * Starts a relay sidecar under the `post-sdk-relay` alias on the gateway's
 * internal network, joins it to the bridge so it reaches the host relay, and
 * waits until the gateway reaches it. Given a `proxyEndpoint` it serves that
 * one call; without one it serves each call whose host relay
 * `publishDockerRelayUpstreamV2` names. The caller names the sidecar, so that
 * its diagnostics and cleanup also cover one that failed to start.
 */
export async function startRelaySidecarV2(input: Readonly<{
  sidecar: string;
  container: string;
  tag: string;
  network: string;
  qa: string;
  /** One call's host relay, as the controller advertises it to the gateway. */
  proxyEndpoint?: string;
  secrets: ReadonlyArray<string>;
  signal: AbortSignal;
  lifecycle?: RelaySidecarLifecycleV2;
  dockerCommand?: typeof runDockerCommandV2;
}>): Promise<void> {
  const dockerCommand = input.dockerCommand ?? runDockerCommandV2;
  await writeFile(join(input.qa, "post-sdk-relay-sidecar.mjs"), await bundleInContainerModuleV2(inContainerModuleV2("relay-sidecar"), {
    upstream: input.proxyEndpoint === undefined ? { file: `/qa/${RELAY_UPSTREAM}` } : relaySidecarUpstream(input.proxyEndpoint),
    port: POST_SDK_RELAY_LISTEN_PORT_V2,
    ...(input.lifecycle?.listenDelayMs === undefined ? {} : { listenDelayMs: input.lifecycle.listenDelayMs }),
    ...(input.lifecycle?.neverListen === undefined ? {} : { neverListen: input.lifecycle.neverListen }),
  }));
  const args = [
    "run", "--detach", "--no-healthcheck", "--name", input.sidecar, "--network", input.network,
    "--network-alias", "post-sdk-relay", "--add-host", "host.docker.internal:host-gateway",
    "--mount", `type=bind,src=${input.qa},dst=/qa,readonly`,
    "--entrypoint", "node", input.tag, "/qa/post-sdk-relay-sidecar.mjs",
  ];
  assertEnvSecretsRedactedV2(args, input.secrets);
  await dockerCommand(args, undefined, input.signal);
  await dockerCommand(["network", "connect", "bridge", input.sidecar], undefined, input.signal);
  input.lifecycle?.onReadinessWait?.();
  await waitForRelaySidecarV2(input.container, POST_SDK_RELAY_LISTEN_PORT_V2, input.signal, input.lifecycle?.readinessDeadlineMs, dockerCommand);
}

/** After a call: the gateway still reaches nothing beyond its network, and its logs show no synthetic provider key. */
export async function assertDockerGatewaySealedV2(
  container: string,
  signal: AbortSignal,
  dockerCommand = runDockerCommandV2,
): Promise<void> {
  await runInContainerModuleV2({
    container, module: inContainerModuleV2("refuse-egress"),
    input: { url: "https://example.com", timeoutMs: 1_000 }, signal, dockerCommand,
  });
  const logs = await dockerCommand(["logs", container], undefined, signal);
  if (logs.includes("post-sdk-synthetic-")) throw new Error("built Docker gateway's logs show a synthetic provider credential");
}

/** Polls the image's healthcheck until it passes, the container fails, or the caller cancels. */
export async function waitForDockerGatewayV2(input: Readonly<{
  container: string;
  signal: AbortSignal;
  budgetMs?: number;
  pollMs?: number;
  dockerCommand?: (args: readonly string[], input?: string, signal?: AbortSignal) => Promise<string>;
}>): Promise<void> {
  const dockerCommand = input.dockerCommand ?? runDockerCommandV2;
  const budget = input.budgetMs === undefined ? undefined : AbortSignal.timeout(input.budgetMs);
  const bounded = budget === undefined ? input.signal : AbortSignal.any([input.signal, budget]);
  let lastReason = "no check finished";
  const stopped = (error: unknown): Error => {
    if (!input.signal.aborted && budget?.aborted) return new Error(`gateway did not pass its healthcheck within ${input.budgetMs} ms; last check: ${lastReason}`);
    return error instanceof Error ? error : new Error(String(error));
  };
  while (true) {
    try {
      await dockerCommand(["exec", "--env", "NODE_OPTIONS=", input.container, "node", "dist/healthcheck.js", "--fail-fast"], undefined, bounded);
      return;
    } catch (error) {
      if (bounded.aborted) throw stopped(error);
      const output = error instanceof DockerCommandFailureV2 ? error.output.trim() : "";
      // Only --fail-fast opts into terminal exit 3; default Docker probes use 0/1.
      if (error instanceof DockerCommandFailureV2 && error.exitCode === 3) throw new Error(`gateway failed its readiness check: ${output.slice(-500)}`);
      lastReason = (output === "" ? (error instanceof Error ? error.message : String(error)) : output).slice(-500);
    }
    let running: string;
    try {
      running = await dockerCommand(["inspect", "--format", "{{.State.Running}}", input.container], undefined, bounded);
    } catch (error) {
      throw stopped(error);
    }
    if (running.trim() !== "true") throw new Error(`gateway exited before it passed its healthcheck; last check: ${lastReason}`);
    try {
      await delay(input.pollMs ?? 1_000, undefined, { signal: bounded });
    } catch (error) {
      throw stopped(error);
    }
  }
}

const PUBLIC_INVOKE_REPORT_PATH = "/tmp/post-sdk-public-invoke.json";
const PUBLIC_INVOKE_MODULE = new URL(`../in-container/public-invoke.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url);
const MINT_INFERENCE_KEY_MODULE = new URL(`../in-container/mint-inference-key.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url);

/**
 * Mints the inference key the gateway's public routes take, from inside its
 * container: the image runs user management, which refuses the master key on
 * those routes. The master key travels in the module source on stdin, never in
 * an argv.
 */
export async function mintDockerInferenceKeyV2(input: Readonly<{
  container: string;
  masterKey: string;
  signal?: AbortSignal;
  dockerCommand?: (args: readonly string[], input?: string, signal?: AbortSignal) => Promise<string>;
}>): Promise<string> {
  const mint: MintInferenceKeyInput = { baseUrl: "http://127.0.0.1:4000", masterKey: input.masterKey, name: "post-sdk-built-docker-gateway" };
  const token = await runInContainerModuleV2({
    container: input.container,
    module: MINT_INFERENCE_KEY_MODULE,
    input: mint,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    dockerCommand: input.dockerCommand ?? runDockerCommandV2,
  });
  if (token === "" || /\s/u.test(token)) throw new Error(`minting an inference key printed ${token === "" ? "nothing" : "more than one token"}`);
  return token;
}

function describeInvokeReport(report: PublicInvokeReport): string {
  return `status=${report.status} content-length=${report.contentLength ?? "none"} transfer-encoding=${report.transferEncoding ?? "none"} complete=${report.complete} bytes=${report.bytes} events=${report.events.join(",")}`;
}

function parseInvokeReport(text: string): PublicInvokeReport | undefined {
  try {
    return JSON.parse(text) as PublicInvokeReport;
  } catch {
    return undefined;
  }
}

/**
 * Sends the public request from inside the gateway container and returns the
 * wire it received. The client keeps a copy of its report in the container, so
 * output that `docker exec` lost or cut short is told apart from a bad answer.
 */
export async function invokeDockerPublicRequestV2(input: Readonly<{
  container: string;
  publicRequest: Readonly<{ path: string; headers: HeadersInit; body: string }>;
  signal?: AbortSignal;
  dockerCommand?: (args: readonly string[], input?: string, signal?: AbortSignal) => Promise<string>;
}>): Promise<string> {
  const dockerCommand = input.dockerCommand ?? runDockerCommandV2;
  const invokeInput: PublicInvokeInput = {
    url: `http://127.0.0.1:4000${input.publicRequest.path}`,
    headers: Object.fromEntries(new Headers(input.publicRequest.headers)),
    body: input.publicRequest.body,
    reportPath: PUBLIC_INVOKE_REPORT_PATH,
  };
  const stdout = await runInContainerModuleV2({ container: input.container, module: PUBLIC_INVOKE_MODULE, input: invokeInput, ...(input.signal === undefined ? {} : { signal: input.signal }), dockerCommand });
  const report = parseInvokeReport(stdout);
  if (report === undefined) {
    let kept: string;
    try {
      const copy = await dockerCommand(["exec", input.container, "cat", PUBLIC_INVOKE_REPORT_PATH], undefined, input.signal);
      const keptReport = parseInvokeReport(copy);
      kept = keptReport === undefined ? `unreadable (${copy.length} characters)` : `${describeInvokeReport(keptReport)} (${copy.length} characters)`;
    } catch (error) {
      kept = `unavailable: ${error instanceof Error ? error.message : String(error)}`;
    }
    throw new Error(`docker exec ${stdout.length === 0 ? "returned no output" : `returned ${stdout.length} characters that are not the client's report`}; the client's own report: ${kept}`);
  }
  const body = Buffer.from(report.body, "base64");
  if (body.length === 0 || !report.complete) throw new Error(`public response body was ${report.complete ? "empty" : "incomplete"}: ${describeInvokeReport(report)}`);
  return body.toString("utf8");
}

/**
 * The Docker artifact runner and its focused negatives share this boundary
 * assertion. Keeping the public-wire predicate here prevents the broad
 * image loop from degrading to a text/terminal substring check.
 */
export function assertBuiltDockerPublicWireV2(
  cell: PublicGatewayResponseCellV2,
  wire: string,
  expectedText?: string,
): void {
  assertPublicGatewayResponseV2(cell, wire, expectedText);
  if (wire.length === 0) throw new Error("built Docker gateway returned empty public data");
  const clientDialectId = cell.clientDialectId ?? cell.providerDialectId;
  // This predicates public completion semantics. A cross-public Google route
  // returns the client dialect's usage envelope, not Google's native one.
  const hasUsage = clientDialectId === "google.generate-content"
    ? wire.includes("usageMetadata")
    : wire.includes("usage");
  const terminal = clientDialectId === "openai.chat-completions" ? "[DONE]"
    : clientDialectId === "openai.responses" ? "response.completed"
      : clientDialectId === "anthropic.messages" ? "message_stop" : "STOP";
  if (!hasUsage || (cell.stream && (!wire.includes(terminal) || wire.indexOf(terminal) === 0)))
    throw new Error("built Docker gateway omitted public completion semantics");
  if (!cell.stream) {
    try {
      const body = JSON.parse(wire) as { readonly output?: readonly unknown[]; readonly choices?: readonly unknown[]; readonly content?: readonly unknown[]; readonly candidates?: readonly unknown[] };
      const hasOutput = (body.output?.length ?? 0) + (body.choices?.length ?? 0) + (body.content?.length ?? 0) + (body.candidates?.length ?? 0) > 0;
      if (!hasOutput) throw new Error("missing output");
    } catch {
      throw new Error("built Docker gateway returned malformed buffered public data");
    }
  }
}

export function createBuiltDockerGatewayExecutionV2(
  input: Readonly<{
    cell: PublicGatewayResponseCellV2 & GatewayCellFixtureV2;
    tag: string;
    network: string;
    qa: string;
    state: string;
    /** The gateway's master key: its control plane's credential, which mints the key its public routes take. */
    masterKey: string;
    onCleanupFailure?: () => void;
    dockerCommand?: typeof runDockerCommandV2;
    /** Synthetic artifact cells retain final children for assertions before close. */
    failureDiagnostics?: Readonly<{ secrets: ReadonlyArray<string> }>;
    /** Test-only relay lifecycle controls for actual Docker readiness coverage. */
    sidecar?: RelaySidecarLifecycleV2;
    /** Test-only: hold or fail the gateway's start, or shorten its readiness budget. */
    gateway?: Readonly<{ readonly startDelayMs?: number; readonly exitDuringStart?: boolean; readonly readinessBudgetMs?: number }>;
  }>,
  session?: GatewaySessionV2,
): ExternalGatewayExecutionV2 & {
  close(): Promise<void>;
  failure(error: unknown): Promise<Error>;
} {
  const dockerCommand = input.dockerCommand ?? runDockerCommandV2;
  let previousPublicWire: string | undefined;
  let retainedContainer: string | undefined;
  let retainedSidecar: string | undefined;
  let diagnosticContainer: string | undefined;
  let diagnosticSidecar: string | undefined;
  // Each gateway's inference key, minted once it is up, carries every public
  // request to it and joins the secrets its diagnostics redact.
  let publicKey: string | undefined;
  const secrets = [...(input.failureDiagnostics?.secrets ?? [
    input.masterKey,
    ...Object.values(POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2),
  ])];
  const failure = (error: unknown): Promise<Error> =>
    input.failureDiagnostics === undefined
      ? Promise.resolve(
          error instanceof Error ? error : new Error(String(error)),
        )
      : dockerFailureErrorV2({
          error,
          children: { gateway: diagnosticContainer, sidecar: diagnosticSidecar },
          secrets,
          dockerCommand,
        });
  const close = async () => {
    const container = retainedContainer;
    const sidecar = retainedSidecar;
    retainedContainer = undefined;
    retainedSidecar = undefined;
    try {
      await cleanupDockerChildrenV2({
        container,
        sidecar,
        onFailure: () => input.onCleanupFailure?.(),
        dockerCommand,
      });
    } catch (error) {
      throw await failure(error);
    }
  };
  return {
    close,
    failure,
    execute: async ({
      proxyEndpoint,
      nativeRequestPredicate,
      relayCapability,
      signal,
    }) => {
      let container = retainedContainer;
      let sidecar: string | undefined;
      let keepSession = false;
      let succeeded = false;
      let executionError: unknown;
      try {
        const preloadPath = join(input.qa, "post-sdk-docker-preload.mjs");
        const relayEndpoint = dockerRelayEndpointV2(proxyEndpoint);
        const preload = createExternalGatewayPreloadV2({ proxyEndpoint: relayEndpoint, relayCapability, predicate: nativeRequestPredicate, expectedCredentialSha256: syntheticCredentialDigestForPredicateV2(nativeRequestPredicate), ...(session === undefined ? {} : { callBindingFile: "/qa/active-call.json" }) });
        const startHold = [
          ...(input.gateway?.startDelayMs === undefined ? [] : [`await new Promise((resolve) => setTimeout(resolve, ${input.gateway.startDelayMs}));`]),
          ...(input.gateway?.exitDuringStart === true ? ["process.exit(1);"] : []),
        ];
        await writeFile(preloadPath, [...startHold, preload].join("\n"));
        if (container === undefined) {
          container = `tokedex-post-sdk-docker-${postSdkResourceIdV2()}`;
          diagnosticContainer = container;
          const args = [
            "run",
            "--detach",
            "--no-healthcheck",
            "--name",
            container,
            "--network",
            input.network,
            "--mount",
            `type=bind,src=${input.state},dst=/home/node/.tokedex`,
            "--mount",
            `type=bind,src=${input.qa},dst=/qa`,
            "--env",
            `TOKEDEX_MASTER_KEY=${input.masterKey}`,
            ...POST_SDK_SYNTHETIC_PROVIDER_KEY_DOCKER_ARGS_V2,
            "--env",
            "NODE_OPTIONS=--import=file:///qa/post-sdk-docker-preload.mjs",
            input.tag,
          ];
          assertEnvSecretsRedactedV2(args, secrets);
          await dockerCommand(args, undefined, signal);
          await waitForDockerGatewayV2({
            container,
            signal,
            ...(input.gateway?.readinessBudgetMs === undefined ? {} : { budgetMs: input.gateway.readinessBudgetMs }),
            dockerCommand,
          });
          publicKey = await mintDockerInferenceKeyV2({ container, masterKey: input.masterKey, signal, dockerCommand });
          secrets.push(publicKey);
        }
        if (publicKey === undefined) throw new Error("built Docker gateway has no inference key for its retained gateway");
        if (session !== undefined) {
          // This preload seals the predicate itself; the binding names only the call's relay.
          await publishDockerCallBindingV2({ qa: input.qa, container, binding: JSON.stringify({ proxyEndpoint: relayEndpoint, relayCapability }), signal, dockerCommand });
        }
        sidecar = `${container}-relay-${postSdkResourceIdV2()}`;
        diagnosticSidecar = sidecar;
        await startRelaySidecarV2({
          sidecar, container, tag: input.tag, network: input.network, qa: input.qa, proxyEndpoint, secrets, signal,
          ...(input.sidecar === undefined ? {} : { lifecycle: input.sidecar }),
          dockerCommand,
        });
        const publicRequest = session?.nextRequest(previousPublicWire, publicKey) ?? publicRequestForGatewayCellV2(input.cell, publicKey);
        const wire = await invokeDockerPublicRequestV2({ container, publicRequest, signal, dockerCommand });
        if (session === undefined) assertBuiltDockerPublicWireV2(input.cell, wire);
        await assertDockerGatewaySealedV2(container, signal, dockerCommand);
        const result = session?.assertResponse(wire) ?? "passed";
        previousPublicWire = wire;
        keepSession = result === "continue";
        succeeded = true;
        retainedContainer =
          keepSession || input.failureDiagnostics !== undefined
            ? container
            : undefined;
        retainedSidecar =
          !keepSession && input.failureDiagnostics !== undefined
            ? sidecar
            : undefined;
        return result;
      } catch (error) {
        executionError = input.failureDiagnostics === undefined ? error : await failure(error);
        throw executionError;
      } finally {
        const errors = await removeDockerCallBindingV2(input.qa);
        if (!succeeded) retainedContainer = undefined;
        try {
          await cleanupDockerChildrenV2({
            container:
              succeeded &&
              (keepSession || input.failureDiagnostics !== undefined)
                ? undefined
                : container,
            sidecar:
              succeeded &&
              !keepSession &&
              input.failureDiagnostics !== undefined
                ? undefined
                : sidecar,
            onFailure: () => input.onCleanupFailure?.(),
            dockerCommand,
          });
        } catch (error) {
          errors.push(error);
        }
        if (errors.length > 0) {
          input.onCleanupFailure?.();
          throw executionError ?? (await failure(errors[0]));
        }
      }
    },
  };
}
