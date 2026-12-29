import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import type { CompiledProviderConfiguration } from "@tokedex/provider-configuration";
import type { CallReservation } from "../framework/call-budget.js";
import type { PostSdkCaseBindingV2 } from "./binding-v2.js";
import { resolveSealedCaseAuthorityV2 } from "./sealed-case-authority-v2.js";
import {
  createNativeTransportPortV2,
  createPreparedExecutorPortV2,
  validateConsumedPrerequisitePermitV2,
  type NativeTransportPortV2,
  type PortBindingV2,
  type PreparedExecutorPortV2,
} from "./ports-v2.js";
import {
  externalGatewayExecutorRevisionV2,
  nativeRequestPredicateFromCompiledV2,
  type ExternalGatewayNativeRequestPredicateV2,
} from "./external-gateway-contract-v2.js";
import type { IncomingMessage, ServerResponse } from "node:http";

const REDACTED_PLACEHOLDER = "«redacted»";

/** Replaces every occurrence of a known local-only credential with a placeholder. */
export function redactKnownSecrets(text: string, redact: ReadonlyArray<string>): string {
  let result = text;
  for (const secret of redact) {
    if (secret.length === 0) continue;
    result = result.split(secret).join(REDACTED_PLACEHOLDER);
  }
  return result;
}

/** Appends `chunk`, keeping only the trailing `limit` UTF-16 code units — the tail is where a crash reason lands. */
export function appendTailBounded(text: string, chunk: string, limit: number): string {
  const combined = text + chunk;
  return combined.length > limit ? combined.slice(combined.length - limit) : combined;
}

export interface ExternalGatewayExecutionV2 {
  /** Starts one real gateway artifact and drives its public request to completion. */
  execute(input: {
    readonly proxyEndpoint: string;
    readonly signal: AbortSignal;
    readonly caseBinding: PostSdkCaseBindingV2;
    readonly reservation: CallReservation;
    readonly nativeRequestPredicate: ExternalGatewayNativeRequestPredicateV2;
    /** Per-run test relay capability; never a provider credential. */
    readonly relayCapability: string;
  }): Promise<"continue" | "passed">;
}

export interface ExternalGatewayExecutorV2 {
  readonly compiled: CompiledProviderConfiguration;
  readonly caseBinding: PostSdkCaseBindingV2;
  readonly binding: PortBindingV2;
  readonly gateway: ExternalGatewayExecutionV2;
  /** Must match the stream variant sealed in the executor revision. */
  readonly nativeStream?: boolean;
  /** Synthetic offline provider response. This is the controller-counted transport. */
  readonly rawFetch: typeof fetch;
  /**
   * A Docker gateway reaches the relay at an advertised address while the ordinary Node
   * cohort remains loopback-only.  Both values are test-owned, never route
   * authority, and are deliberately explicit rather than inferred from env.
   */
  readonly relay?: Readonly<{
    readonly bindHost: "127.0.0.1" | "0.0.0.0";
    readonly advertisedHost: string;
    /** The only accepted incoming path; defaults to the private preload relay. */
    readonly path?: string;
  }>;
}

export interface ExternalGatewayExecutorPortsV2 {
  readonly transport: NativeTransportPortV2;
  readonly executor: PreparedExecutorPortV2;
}

export function assertSealedAuthority(
  input: Pick<ExternalGatewayExecutorV2, "compiled" | "caseBinding" | "binding" | "nativeStream">,
): ExternalGatewayNativeRequestPredicateV2 {
  const { deployment, operation, group } = resolveSealedCaseAuthorityV2(
    input,
    "external gateway executor does not match sealed compiled authority",
  );
  const predicate = nativeRequestPredicateFromCompiledV2({
    deployment,
    operation,
    ...(input.nativeStream === undefined ? {} : { stream: input.nativeStream }),
  });
  if (
    input.binding.revision !==
    externalGatewayExecutorRevisionV2({
      groupId: group.groupId,
      implementationClosureDigest: input.binding.implementationClosureDigest,
      predicate,
    })
  ) {
    throw new Error(
      "external gateway executor predicate is not sealed in its contract revision",
    );
  }
  return predicate;
}

function hasRelayCapability(actual: string | null, expected: string): boolean {
  if (actual === null) return false;
  const received = Buffer.from(actual);
  const sealed = Buffer.from(expected);
  return received.length === sealed.length && timingSafeEqual(received, sealed);
}

async function requestFromNode(
  request: IncomingMessage,
): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of request)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return new Request(`http://127.0.0.1${request.url ?? "/"}`, {
    headers: request.headers as HeadersInit,
    ...(request.method === undefined ? {} : { method: request.method }),
    ...(chunks.length === 0 ? {} : { body: Buffer.concat(chunks) }),
  });
}

async function writeResponse(
  response: ServerResponse,
  upstream: Response,
): Promise<void> {
  response.statusCode = upstream.status;
  const omitted = new Set([
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
    // This relay streams the Fetch body, not the upstream transfer bytes.
    "content-length",
  ]);
  for (const token of (upstream.headers.get("connection") ?? "").split(",")) {
    if (token.trim() !== "") omitted.add(token.trim().toLowerCase());
  }
  // Node Fetch decodes these complete coding chains but retains their headers.
  // Unknown codings remain opaque and must keep their representation metadata.
  const codings = upstream.headers.get("content-encoding")?.toLowerCase().split(",").map(value => value.trim());
  if (codings?.every(coding => ["gzip", "x-gzip", "deflate", "br"].includes(coding))) omitted.add("content-encoding");
  for (const [name, value] of upstream.headers) {
    if (!omitted.has(name) && name !== "set-cookie") response.setHeader(name, value);
  }
  if (!omitted.has("set-cookie")) {
    const cookies = upstream.headers.getSetCookie();
    if (cookies.length > 0) response.setHeader("set-cookie", cookies);
  }
  const reader = upstream.body?.getReader();
  if (reader === undefined) {
    response.end();
    return;
  }
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  response.once("close", cancel);
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (!response.write(Buffer.from(next.value)))
        await once(response, "drain");
    }
    response.end();
  } finally {
    response.off("close", cancel);
  }
}

/**
 * Bridges an unmodified gateway artifact to the post-SDK controller. A generated,
 * test-only preload checks its original provider target and forwards the native
 * bytes to this loopback server. The server invokes `nativeTransport` exactly
 * once; it never receives a permit, authorization token, or router header.
 */
export function createExternalGatewayExecutorPortsV2(
  input: ExternalGatewayExecutorV2,
): ExternalGatewayExecutorPortsV2 {
  const nativeRequestPredicate = assertSealedAuthority(input);
  let activeRequest: Request | undefined;
  let activeRequestSignal: AbortSignal | undefined;
  let active = false;
  const transport = createNativeTransportPortV2({
    binding: input.binding,
    async dispatch({
      signal,
      permit,
      caseBinding,
      reservation,
    }): Promise<Response> {
      validateConsumedPrerequisitePermitV2(permit);
      const request = activeRequest;
      if (
        !active ||
        request === undefined ||
        caseBinding !== input.caseBinding ||
        reservation.caseId !== caseBinding.authority.scenario.caseId ||
        reservation.providerId !==
          caseBinding.authority.scenario.route.providerId
      )
        throw new Error(
          "external gateway transport lacks a bound final SDK request",
        );
      return input.rawFetch(request, { signal: activeRequestSignal ?? signal });
    },
  });
  const executor = createPreparedExecutorPortV2({
    binding: input.binding,
    async execute({
      signal,
      caseBinding,
      reservation,
      resolvePrerequisite,
      nativeTransport,
    }): Promise<"continue" | "passed"> {
      if (active || caseBinding !== input.caseBinding)
        throw new Error("external gateway executor is not bound to this case");
      active = true;
      let forwarded = 0;
      const relayCapability = randomBytes(32).toString("base64url");
      const server = createServer((incoming, outgoing) => void (async () => {
        try {
          const relayPath = input.relay?.path ?? "/post-sdk-final-fetch";
          if (
            incoming.method !== "POST" ||
            incoming.url !== relayPath ||
            signal.aborted
          )
            throw new Error(
              "external gateway proxy rejected an unsealed request path",
            );
          const suppliedCapability =
            incoming.headers["x-tokedex-post-sdk-relay-capability"];
          if (
            !hasRelayCapability(
              typeof suppliedCapability === "string"
                ? suppliedCapability
                : null,
              relayCapability,
            )
          )
            throw new Error(
              "external gateway proxy rejected an unsealed relay capability",
            );
          if (forwarded !== 0)
            throw new Error(
              "external gateway proxy permits one live final SDK fetch",
            );
          // Claim before reading the body so concurrent connections cannot pass.
          forwarded += 1;
          const request = await requestFromNode(incoming);
          const body = (await request.clone().json()) as {
            readonly model?: unknown;
            readonly stream?: unknown;
          };
          const authorization = request.headers.get(
            nativeRequestPredicate.authorizationHeader,
          );
          const authShapeValidated =
            request.headers.get("x-tokedex-post-sdk-auth-shape") ===
              "validated" ||
            (authorization !== null &&
              (nativeRequestPredicate.authorizationScheme === "Bearer"
                ? authorization.startsWith("Bearer ")
                : authorization.length > 0));
          if (
            (nativeRequestPredicate.modelLocation === "body" &&
              body.model !== nativeRequestPredicate.model) ||
            (nativeRequestPredicate.streamLocation === "body" &&
              (nativeRequestPredicate.stream
                ? body.stream !== true
                : body.stream === true)) ||
            !authShapeValidated
          )
            throw new Error(
              "external gateway proxy rejected unsealed native request facts",
            );
          const headers = new Headers();
          for (const name of [
            "accept",
            "content-type",
            "anthropic-version",
          ] as const) {
            const value = request.headers.get(name);
            if (value !== null) headers.set(name, value);
          }
          activeRequest = new Request(nativeRequestPredicate.url, {
            method: nativeRequestPredicate.method,
            headers,
            body: await request.arrayBuffer(),
            redirect: "error",
          });
          const disconnected = new AbortController();
          const abortOnDisconnect = () => disconnected.abort();
          incoming.once("aborted", abortOnDisconnect);
          outgoing.once("close", abortOnDisconnect);
          activeRequestSignal = AbortSignal.any([signal, disconnected.signal]);
          try {
            // Gateway startup must not hold a provider credential.  The sealed
            // relay has now admitted its sole native request, so acquire the
            // reservation-scoped prerequisite at the last possible boundary.
            resolvePrerequisite();
            await writeResponse(outgoing, await nativeTransport());
          } finally {
            activeRequest = undefined;
            activeRequestSignal = undefined;
            incoming.off("aborted", abortOnDisconnect);
            outgoing.off("close", abortOnDisconnect);
          }
        } catch {
          // This is a private test relay. Keep gateway error output secret-free.
          if (!outgoing.headersSent) outgoing.statusCode = 502;
          outgoing.end('{"error":"offline post-SDK proxy rejected request"}');
        }
      })());
      try {
        const bindHost = input.relay?.bindHost ?? "127.0.0.1";
        const advertisedHost = input.relay?.advertisedHost ?? "127.0.0.1";
        server.listen(0, bindHost);
        await once(server, "listening");
        const address = server.address();
        if (address === null || typeof address === "string")
          throw new Error("external gateway proxy did not bind loopback");
        const gatewayExecution = input.gateway.execute({
          proxyEndpoint: `http://${advertisedHost}:${address.port}${input.relay?.path ?? "/post-sdk-final-fetch"}`,
          signal,
          caseBinding,
          reservation,
          nativeRequestPredicate,
          relayCapability,
        });
        // A gateway can still be starting when the controller deadline or caller
        // cancels. The code-owned gateways must settle their cleanup before this
        // relay closes; a bounded failure exposes a non-cooperative gateway rather
        // than orphaning its process or Docker resources in the background.
        let removeAbortListener: (() => void) | undefined;
        const aborted = new Promise<never>((_resolve, reject) => {
          const abort = () =>
            reject(
              new Error("external gateway execution aborted before relay entry"),
            );
          if (signal.aborted) abort();
          else {
            signal.addEventListener("abort", abort, { once: true });
            removeAbortListener = () =>
              signal.removeEventListener("abort", abort);
          }
        });
        let outcome: "continue" | "passed";
        try {
          outcome = await Promise.race([gatewayExecution, aborted]);
        } catch (error) {
          if (signal.aborted) {
            let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                gatewayExecution.then(
                  () => undefined,
                  () => undefined,
                ),
                new Promise<never>((_resolve, reject) => {
                  cleanupTimer = setTimeout(
                    () =>
                      reject(
                        new Error(
                          "external gateway did not settle after controller cancellation",
                        ),
                      ),
                    5_000,
                  );
                }),
              ]);
            } finally {
              if (cleanupTimer !== undefined) clearTimeout(cleanupTimer);
            }
          }
          throw error;
        } finally {
          removeAbortListener?.();
        }
        if (forwarded !== 1)
          throw new Error("gateway artifact did not reach one final SDK fetch");
        return outcome;
      } finally {
        activeRequest = undefined;
        activeRequestSignal = undefined;
        active = false;
        await new Promise<void>((resolve, reject) =>
          server.close((error) =>
            error === undefined ? resolve() : reject(error),
          ),
        );
      }
    },
  });
  return Object.freeze({ transport, executor });
}
