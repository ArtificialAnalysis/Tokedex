import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPILED_GATEWAY_AUTHORING } from "@tokedex/provider-runtime-assets/compiled-authority";
import type { ExternalGatewayExecutionV2 } from "./external-gateway-executor-v2.js";
import { mintInferenceKey } from "../in-container/mint-inference-key.js";
import { createExternalGatewayPreloadV2 } from "./external-gateway-preload-v2.js";
import { POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2, syntheticCredentialDigestForPredicateV2, publicRequestForGatewayCellV2, type GatewayCellFixtureV2, type GatewaySessionV2 } from "./gateway-cell-fixtures-v2.js";
import { assertPublicGatewayResponseV2 } from "./public-response-v2.js";
import { observeBuiltCli } from "./built-node-cli-process.js";

const MASTER_KEY = "post-sdk-built-cli-master-0123456789";
const VERIFIER_ROOT = "d".repeat(64);
const PASSWORD_PEPPER = "e".repeat(64);
const CLI_ENTRY = new URL("../../../gateway/dist/cli.js", import.meta.url);

// The store asks for port 0, so the child binds a port of its own choosing and
// names it in its listening banner: gateways started at once, as concurrent
// cells start them, can never be handed the same port.
//
// That leaves every cell's store the same document pair (the pair's random
// publication id aside), and writing one costs about two seconds on the test
// process's one thread, which concurrent cells would queue for. So it is
// written once per process and copied into each cell's own state directory.
let storeTemplate: Promise<string> | undefined;

async function writeCompiledStore(home: string): Promise<void> {
  storeTemplate ??= (async () => {
    const template = await mkdtemp(join(tmpdir(), "tokedex-post-sdk-store-"));
    process.once("exit", () => rmSync(template, { recursive: true, force: true }));
    await writeCompiledStoreDocuments(template);
    return template;
  })();
  await cp(join(await storeTemplate, ".tokedex"), join(home, ".tokedex"), { recursive: true });
}

async function writeCompiledStoreDocuments(home: string): Promise<void> {
  const { computeMasterKeyVerifier } = await import(new URL("../../../gateway/dist/auth/master-key.js", import.meta.url).href);
  const { createFileDocumentPairStore } = await import(new URL("../../../gateway/dist/config/file-document-pair.js", import.meta.url).href);
  const { createSplitConfigStore } = await import(new URL("../../../gateway/dist/config/split-store.js", import.meta.url).href);
  const { createInstalledCompiledGatewayAuthority } = await import(new URL("../../../gateway/dist/compiled/installed-authority.js", import.meta.url).href);
  const installed = createInstalledCompiledGatewayAuthority();
  // This getter clones the validated immutable template for each fresh store.
  const generated = installed.initialAdminConfiguration;
  const store = createSplitConfigStore(createFileDocumentPairStore(join(home, ".tokedex", "config.json")), { TOKEDEX_VERIFIER_ROOT: VERIFIER_ROOT }, installed);
  await store.write({
    config: {

      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER_KEY, { TOKEDEX_VERIFIER_ROOT: VERIFIER_ROOT }) },
    },
    keys: {},

    catalogueAuthoring: COMPILED_GATEWAY_AUTHORING,
      compiledAuthoring: generated.compiledAuthoring,
    adminConfiguration: generated.adminConfiguration,
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

function clientDialectIdForCell(cell: GatewayCellFixtureV2): string {
  return cell.clientDialectId ?? cell.providerDialectId;
}

function assertBufferedPublicResponse(cell: GatewayCellFixtureV2, publicWire: string): void {
  const clientDialectId = clientDialectIdForCell(cell);
  let body: Record<string, unknown> | undefined;
  try {
    body = asRecord(JSON.parse(publicWire));
  } catch {
    throw new Error("built Node gateway returned malformed buffered public data");
  }
  if (body === undefined) throw new Error("built Node gateway returned malformed buffered public data");

  if (clientDialectId === "openai.chat-completions") {
    const choice = asRecord((body.choices as unknown[] | undefined)?.[0]);
    if (!isNonEmptyString(asRecord(choice?.message)?.content) || asRecord(body.usage) === undefined)
      throw new Error("built Node gateway omitted buffered public completion semantics");
    return;
  }
  if (clientDialectId === "openai.responses") {
    const output = asRecord((body.output as unknown[] | undefined)?.[0]);
    const content = asRecord((output?.content as unknown[] | undefined)?.[0]);
    if (body.status !== "completed" || !isNonEmptyString(content?.text) || asRecord(body.usage) === undefined)
      throw new Error("built Node gateway omitted buffered public completion semantics");
    return;
  }
  if (clientDialectId === "anthropic.messages") {
    const content = asRecord((body.content as unknown[] | undefined)?.[0]);
    if (body.stop_reason === null || !isNonEmptyString(content?.text) || asRecord(body.usage) === undefined)
      throw new Error("built Node gateway omitted buffered public completion semantics");
    return;
  }
  const candidate = asRecord((body.candidates as unknown[] | undefined)?.[0]);
  const content = asRecord(candidate?.content);
  const part = asRecord((content?.parts as unknown[] | undefined)?.[0]);
  if (candidate?.finishReason !== "STOP" || !isNonEmptyString(part?.text) || asRecord(body.usageMetadata) === undefined)
    throw new Error("built Node gateway omitted buffered public completion semantics");
}

function streamFrames(publicWire: string): readonly Readonly<{ event: string; data: unknown }>[] {
  const frames: Array<{ event: string; data: unknown }> = [];
  for (const frame of publicWire.split("\n\n")) {
    if (frame.length === 0) continue;
    const event = frame.split("\n").find((line) => line.startsWith("event: "))?.slice(7) ?? "";
    const data = frame.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
    if (data === undefined) throw new Error("built Node gateway returned malformed stream data");
    if (data === "[DONE]") {
      frames.push({ event, data });
      continue;
    }
    try {
      frames.push({ event, data: JSON.parse(data) });
    } catch {
      throw new Error("built Node gateway returned malformed stream data");
    }
  }
  return frames;
}

function assertStreamedPublicResponse(cell: GatewayCellFixtureV2, publicWire: string): void {
  const clientDialectId = clientDialectIdForCell(cell);
  const frames = streamFrames(publicWire);
  const frameData = frames.map(({ data }) => asRecord(data));
  if (clientDialectId === "openai.chat-completions") {
    const firstDelta = frameData.findIndex((body) => isNonEmptyString(asRecord((body?.choices as unknown[] | undefined)?.[0])?.delta && asRecord(asRecord((body?.choices as unknown[] | undefined)?.[0])?.delta)?.content));
    const terminal = frames.findIndex(({ data }) => data === "[DONE]");
    const usage = frameData.some((body) => asRecord(body?.usage) !== undefined);
    if (firstDelta < 0 || terminal < firstDelta || !usage)
      throw new Error("built Node gateway omitted streamed public completion semantics");
    return;
  }
  if (clientDialectId === "openai.responses") {
    const firstDelta = frames.findIndex(({ event, data }) => event === "response.output_text.delta" && isNonEmptyString(asRecord(data)?.delta));
    const terminal = frames.findIndex(({ event, data }) => event === "response.completed" && asRecord(asRecord(data)?.response)?.status === "completed");
    const usage = frameData.some((body) => asRecord(asRecord(body?.response)?.usage) !== undefined);
    if (firstDelta < 0 || terminal < firstDelta || !usage)
      throw new Error("built Node gateway omitted streamed public completion semantics");
    return;
  }
  if (clientDialectId === "anthropic.messages") {
    const firstDelta = frames.findIndex(({ event, data }) => event === "content_block_delta" && isNonEmptyString(asRecord(asRecord(data)?.delta)?.text));
    const terminal = frames.findIndex(({ event }) => event === "message_stop");
    const usage = frames.some(({ event, data }) => event === "message_delta" && asRecord(data)?.usage !== undefined);
    if (firstDelta < 0 || terminal < firstDelta || !usage)
      throw new Error("built Node gateway omitted streamed public completion semantics");
    return;
  }
  const firstDelta = frameData.findIndex((body) => {
    const candidate = asRecord((body?.candidates as unknown[] | undefined)?.[0]);
    return isNonEmptyString(asRecord((asRecord(candidate?.content)?.parts as unknown[] | undefined)?.[0])?.text);
  });
  const terminal = frameData.findIndex((body) => asRecord((body?.candidates as unknown[] | undefined)?.[0])?.finishReason === "STOP");
  const usage = frameData.some((body) => asRecord(body?.usageMetadata) !== undefined);
  if (firstDelta < 0 || terminal < firstDelta || !usage)
    throw new Error("built Node gateway omitted streamed public completion semantics");
}

function assertPublicResponse(cell: GatewayCellFixtureV2, publicWire: string): void {
  assertPublicGatewayResponseV2(cell, publicWire);
  if (publicWire.length === 0) throw new Error("built Node gateway returned empty public data");
  if (cell.stream) assertStreamedPublicResponse(cell, publicWire);
  else assertBufferedPublicResponse(cell, publicWire);
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
  try {
    child.kill("SIGTERM");
    await exited;
  } finally {
    clearTimeout(timer);
  }
}

/** A started built Node gateway: its own state directory, the port its child bound, and the inference key minted on it. */
export type BuiltNodeGatewayV2 = Readonly<{ home: string; port: number; child: ChildProcess; publicKey: string }>;

const cancelledError = () => new Error("built Node gateway execution cancelled");

/**
 * Starts the built CLI in a fresh state directory, with the preload the given
 * function writes for that directory, and mints its inference key. The child
 * binds its own port, so nothing it is given can be another gateway's. On
 * failure or cancellation it leaves no child or directory behind.
 */
export async function startBuiltNodeGatewayV2(input: Readonly<{ preload: (home: string) => string; signal: AbortSignal }>): Promise<BuiltNodeGatewayV2> {
  const { signal } = input;
  const home = await mkdtemp(join(tmpdir(), "tokedex-post-sdk-cli-"));
  let child: ChildProcess | undefined;
  const abort = () => {
    if (child !== undefined) void stop(child).catch(() => undefined);
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) throw cancelledError();
    await writeCompiledStore(home);
    if (signal.aborted) throw cancelledError();
    const preload = join(home, "offline-native-preload.mjs");
    await writeFile(preload, input.preload(home));
    const cli = observeBuiltCli(spawn(process.execPath, [CLI_ENTRY.pathname], {
      env: { HOME: home, USERPROFILE: home, TOKEDEX_MASTER_KEY: MASTER_KEY, TOKEDEX_VERIFIER_ROOT: VERIFIER_ROOT, TOKEDEX_PASSWORD_PEPPER: PASSWORD_PEPPER, TOKEDEX_OBSERVABILITY: "off", ...POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2, NODE_OPTIONS: `--import=${preload}` },
      stdio: ["ignore", "pipe", "pipe"],
    }));
    child = cli.child;
    const port = await cli.waitForListening({ signal });
    const publicKey = await mintInferenceKey({ baseUrl: `http://127.0.0.1:${port}`, masterKey: MASTER_KEY, name: "post-sdk-built-node-gateway" }, signal);
    return { home, port, child, publicKey };
  } catch (error) {
    if (child !== undefined) await stop(child);
    await rm(home, { recursive: true, force: true });
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Stops a started gateway and removes its state directory. */
export async function closeBuiltNodeGatewayV2(gateway: BuiltNodeGatewayV2): Promise<void> {
  await stop(gateway.child);
  await rm(gateway.home, { recursive: true, force: true });
}

/**
 * Code-owned driver for the built Node CLI gateway. Its child gets only synthetic keys. The
 * master key mints the inference key every public request carries.
 */
export function createBuiltNodeGatewayExecutionV2(cell: GatewayCellFixtureV2, session?: GatewaySessionV2): ExternalGatewayExecutionV2 & { close(): Promise<void> } {
  let previousPublicWire: string | undefined;
  let retained: BuiltNodeGatewayV2 | undefined;
  const close = async () => {
    const current = retained;
    retained = undefined;
    if (current !== undefined) await closeBuiltNodeGatewayV2(current);
  };
  return {
    close,
    execute: async ({ proxyEndpoint, nativeRequestPredicate, relayCapability, signal }) => {
      let gateway = retained;
      let keepSession = false;
      let cancelled = signal.aborted;
      const abort = () => {
        cancelled = true;
        if (gateway !== undefined) void stop(gateway.child).catch(() => undefined);
      };
      signal.addEventListener("abort", abort, { once: true });
      try {
        if (cancelled) throw cancelledError();
        gateway ??= await startBuiltNodeGatewayV2({
          preload: (home) => createExternalGatewayPreloadV2({ proxyEndpoint, relayCapability, predicate: nativeRequestPredicate, expectedCredentialSha256: syntheticCredentialDigestForPredicateV2(nativeRequestPredicate), ...(session === undefined ? {} : { callBindingFile: join(home, 'active-call.json') }) }),
          signal,
        });
        if (cancelled) throw cancelledError();
        const { home, port, publicKey } = gateway;
        if (session !== undefined) await writeFile(join(home, 'active-call.json'), JSON.stringify({ proxyEndpoint, relayCapability }), { mode: 0o600 });
        const request = session?.nextRequest(previousPublicWire, publicKey) ?? publicRequestForGatewayCellV2(cell, publicKey);
        const response = await fetch(`http://127.0.0.1:${port}${request.path}`, { method: "POST", headers: request.headers, body: request.body, signal });
        if (!response.ok) throw new Error("built Node gateway rejected its sealed public request");
        const publicWire = await response.text();
        if (session === undefined) assertPublicResponse(cell, publicWire);
        else {
          const result = session.assertResponse(publicWire);
          previousPublicWire = publicWire;
          keepSession = result === 'continue';
          if (keepSession) retained = gateway;
          return result;
        }
        return "passed";
      } catch (error) {
        if (cancelled || signal.aborted) throw cancelledError();
        throw error;
      } finally {
        signal.removeEventListener("abort", abort);
        if (gateway !== undefined && session !== undefined) await rm(join(gateway.home, 'active-call.json'), { force: true });
        if (!keepSession) {
          retained = undefined;
          if (gateway !== undefined) await closeBuiltNodeGatewayV2(gateway);
        }
      }
    },
  };
}
