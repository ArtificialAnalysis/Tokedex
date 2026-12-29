import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

import { fixtureId } from "./fixtures.js";
import type { Fixture, ServedResponse } from "./fixtures.js";
import { isRecord } from "./json.js";
import type { JsonRecord } from "./json.js";
import { matchProviderWire, PROVIDER_WIRES, type ProviderWireEntry } from "./wires.js";
import { parsePathTags } from "./path-tags.js";
import { reassembleStream } from "./reassemble.js";
import { holdsSlotValue } from "./slot-evidence.js";
import { synthesizeStream } from "./sse.js";
import {
  AWS_EVENT_STREAM_CONTENT_TYPE,
  awsEventStreamToConverse,
  converseToAwsEventStream,
  awsEventStreamToSse,
  sseToAwsEventStream,
} from "./aws-event-stream.js";

function jsonResponse(
  response: ServerResponse,
  status: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload);
  if (response.headersSent) {
    // The status line is already on the wire (a streaming exchange failed
    // mid-body); writeHead would throw inside the error path itself, so the
    // only honest signal left is severing the connection.
    response.destroy(new Error(body));
    return;
  }
  response.writeHead(status, { "content-type": "application/json" });
  response.end(body);
}

function errorResponse(
  response: ServerResponse,
  status: number,
  message: string,
): void {
  jsonResponse(response, status, {
    error: { code: "mock_provider_error", message, type: "server_error" },
  });
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

interface MockProxyOptions {
  mode: "record" | "replay";
  /** Total upstream header and body deadline in record mode. */
  upstreamTimeoutMs?: number;
  /** Recorder-only real provider keys, by credential variable name. */
  credentials?: Record<string, string> | undefined;
  /** Per-provider upstream origin overrides (tests point these locally). */
  upstreamBases?: Record<string, string> | undefined;
  /** Runtime-only reviewed endpoints supplied by a compiled recorder composition. */
  providerWires?: readonly ProviderWireEntry[] | undefined;
  /** Record mode: the JSONL recording destination. */
  recordingPath?: string | undefined;
  /** Replay mode: the loaded fixture store, keyed by provider/wire/key. */
  fixtures?: Record<string, Fixture> | undefined;
  /** Map a request body on a wire to its fixture key, or undefined. */
  classify: (wire: string, body: JsonRecord) => string | undefined;
  /**
   * Record-only assignment check, before reserving spend or connecting upstream.
   * Refusal codes must match /^[a-z0-9-]{1,64}$/; invalid codes and throws become
   * before-forward-error. Refusals return 500 with x-tokedex-recorder-refusal.
   */
  beforeForward?: (exchange: {
    provider: string;
    wire: string;
    requestModel: string | undefined;
    host: string;
    path: string;
    body: JsonRecord;
  }) => { refuse: string } | undefined;
  /** Template one fixture for one request (see serveFixture). */
  serve: (args: {
    fixture: Fixture;
    requestBody: JsonRecord;
    requestChars: number;
    requestedModel: string;
  }) => ServedResponse | undefined;
  /**
   * Record mode: append one sanitized recording row. The consumer owns
   * redaction; every loaded credential value is passed as a secret.
   */
  appendRecording?:
    | ((path: string, row: JsonRecord, secrets: string[]) => Promise<void>)
    | undefined;
  /**
   * Replay mode only: decide a fault for one classified request before it is
   * served, or undefined to serve it. `deployment` is the `_deployment` tag
   * a caller put in the path (see path-tags.ts), when it did.
   */
  intercept?:
    ((request: InterceptedRequest) => FaultAction | undefined) | undefined;
  /** Replay mode only: the JSON `GET /_ledger/<id>` returns, if any. */
  ledger?: ((id: string) => unknown) | undefined;
  /**
   * Record mode only: the spend guard every call to a real provider passes
   * first. A refused call is answered with a 503 naming the refusal and never
   * forwarded.
   */
  spend?: SpendGuard | undefined;
}

/** A call to a real provider, as the spend guard sees it before forwarding. */
interface SpendCall {
  provider: string;
  wire: string;
  model: string | undefined;
  body: JsonRecord;
  bodyBytes: number;
}

interface SpendGuard {
  /**
   * Hold a call's cost before it is forwarded, or refuse it. `settle` gets the
   * provider's answer, or no body when the call failed before one arrived.
   */
  reserve(call: SpendCall): Promise<
    | { refused: string }
    | {
        /** The body to forward instead, when the guard caps what it holds for. */
        forward?: JsonRecord;
        /** Exact final JSON priced and size-checked by the guard. */
        serializedBody?: string;
        settle(status: number, body: unknown): Promise<void>;
      }
  >;
}

interface InterceptedRequest {
  provider: string;
  wire: string;
  key: string | undefined;
  model: string | undefined;
  deployment: string | undefined;
  stream: boolean;
  body: JsonRecord;
}

/**
 * A fault the replay double answers with instead of the fixture: an HTTP
 * error status, a reset connection, no answer at all, or (for a streamed
 * request) the served stream up to its first answer text, then a reset.
 */
type FaultAction =
  | {
      kind: "status";
      status: number;
      body: unknown;
      headers?: Record<string, string>;
    }
  | { kind: "reset" }
  | { kind: "stall" }
  | { kind: "reset-after-first-content" };

/**
 * The stream's events through the first one carrying answer text. Events
 * before it (a start, an empty role or block) commit nothing a caller could
 * not take back.
 */
function throughFirstContent(stream: string): string {
  const events = stream.split(/(?<=\n\n)/u);
  const first = events.findIndex((event) =>
    /"(?:text|content|delta)"\s*:\s*"[^"]/u.test(event),
  );
  return events.slice(0, first === -1 ? 1 : first + 1).join("");
}

const LEDGER_PATH = /^\/_ledger\/([A-Za-z0-9._:-]+)$/u;

function debugInputShape(input: unknown) {
  return Array.isArray(input)
    ? input
        .map((item: unknown) =>
          isRecord(item)
            ? `${String(item.type ?? "?")}:${String(item.role ?? "")}`
            : "?:",
        )
        .join(",")
    : typeof input;
}

function debugToolNames(tools: unknown) {
  return Array.isArray(tools)
    ? tools
        .map((tool: unknown) =>
          isRecord(tool)
            ? String(
                tool.name ??
                  (isRecord(tool.function) ? tool.function.name : "?"),
              )
            : "?",
        )
        .join(",")
    : "";
}

function replyFixture(
  request: IncomingMessage,
  response: ServerResponse,
  entry: Pick<ProviderWireEntry, "wire" | "streamFraming">,
  templated: ServedResponse,
  fault: FaultAction | undefined,
  streaming: boolean,
) {
  if (streaming && templated.status === 200) {
    const eventStream = entry.streamFraming === "aws-event-stream";
    response.writeHead(200, {
      "content-type": eventStream
        ? AWS_EVENT_STREAM_CONTENT_TYPE
        : "text/event-stream; charset=utf-8",
    });
    if (!isRecord(templated.body))
      throw new Error("a streamed fixture body must be a JSON object");
    const stream = synthesizeStream(entry.wire, templated.body);
    const frame = entry.wire === "converse" ? converseToAwsEventStream : sseToAwsEventStream;
    const framed = (events: string) => (eventStream ? frame(events) : events);
    if (fault?.kind === "reset-after-first-content") {
      response.write(framed(throughFirstContent(stream)), () =>
        request.socket.destroy(),
      );
      return;
    }
    response.end(framed(stream));
    return;
  }
  if (fault?.kind === "reset-after-first-content") {
    request.socket.destroy();
    return;
  }
  jsonResponse(response, templated.status, templated.body);
}

/** Every case of each slot value, cut from a reply before the gateway or a row sees it. */
function scrubSlotValues(text: string, values: readonly string[]): string {
  return values.filter((value) => value !== "").reduce(
    (out, value) => out.replace(new RegExp(value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "giu"), "[redacted]"),
    text,
  );
}

async function upstreamResponseText(
  upstream: Response,
  response: ServerResponse,
  streaming: boolean,
  contentType: string,
) {
  if (!streaming) return upstream.text();
  response.writeHead(upstream.status, { "content-type": contentType });
  let text = "";
  if (upstream.body !== null) {
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      response.write(Buffer.from(value));
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  }
  response.end();
  return text;
}

function parseUpstreamBody(
  wire: string,
  text: string,
  streamingSuccess: boolean,
): { body: unknown; reassemblyError?: string } {
  try {
    return {
      body: streamingSuccess
        ? reassembleStream(wire, text)
        : (JSON.parse(text) as unknown),
    };
  } catch (error) {
    return {
      body: { raw: text.slice(0, 32_000) },
      reassemblyError: String(
        isRecord(error) ? (error.message ?? error) : error,
      ),
    };
  }
}

function replyImmediateFault(
  request: IncomingMessage,
  response: ServerResponse,
  fault: FaultAction | undefined,
) {
  if (fault?.kind === "status") {
    response.writeHead(fault.status, {
      "content-type": "application/json",
      ...fault.headers,
    });
    response.end(JSON.stringify(fault.body));
    return true;
  }
  if (fault?.kind === "reset") {
    request.socket.destroy();
    return true;
  }
  // A stall leaves the caller's own deadline to decide what happens.
  return fault?.kind === "stall";
}

// One forward's route, read from the wire and the override once and used for
// the rest of the exchange: where it is sent, and, for a signing wire, the
// signer and the upstream it signs for. A signing wire signs for its own
// upstream wherever it sends, so its signed headers may go to an override only
// when that is a loopback stand-in; undefined refuses.
interface ForwardRoute {
  readonly destination: string;
  readonly sign: ProviderWireEntry["signUpstream"];
  readonly signingBase: string;
}

function forwardRoute(entry: ProviderWireEntry, override: string | undefined): ForwardRoute | undefined {
  const sign = entry.signUpstream;
  const signingBase = entry.forwardBase ?? entry.upstreamBase;
  if (override === undefined) return Object.freeze({ destination: signingBase, sign, signingBase });
  if (sign !== undefined) {
    let hostname = "";
    try {
      hostname = new URL(override).hostname;
    } catch {
      // Not a URL: refused below.
    }
    if (hostname !== "127.0.0.1" && hostname !== "[::1]") return undefined;
  }
  return Object.freeze({ destination: override, sign, signingBase });
}

function reservedRequestBody(
  ticket:
    | Exclude<Awaited<ReturnType<SpendGuard["reserve"]>>, { refused: string }>
    | undefined,
  body: JsonRecord,
) {
  return ticket?.serializedBody ?? JSON.stringify(ticket?.forward ?? body);
}

interface FallbackServe {
  fixture: string;
  requestedModel: string;
  servedModel: string;
}

/** A request the served recording could not answer as the provider would. */
interface ReplayMismatch {
  fixture: string;
  requestedModel: string;
  reason: string;
}

interface MockProxy {
  origin: string;
  requestCount(): number;
  /** Each distinct replay served from another model's recording since the last take. */
  takeFallbackServes(): FallbackServe[];
  /** The replay mismatches served since the last take, in order. */
  takeReplayMismatches(): ReplayMismatch[];
  /**
   * Record-mode credential refusals and fixed refusal/failure codes since
   * the last take. Drain exchanges first to include body and sink failures.
   */
  takeRecordRefusals(): string[];
  setFixtures(next: Record<string, Fixture>): void;
  /** Wait for in-flight exchanges and their recording writes before the next cell. */
  drain(): Promise<void>;
  close(): Promise<void>;
}

/**
 * One loopback provider double with two modes, serving every provider wire a
 * gateway can emit. Record forwards to the real provider (the only place
 * real keys exist) with the provider's own auth-header shape and tees
 * sanitized request/response rows. Replay serves checked-in fixtures and
 * never opens a network connection.
 */
async function startMockProxy(options: MockProxyOptions): Promise<MockProxy> {
  if (
    options.upstreamTimeoutMs !== undefined &&
    (!Number.isSafeInteger(options.upstreamTimeoutMs) ||
      options.upstreamTimeoutMs <= 0 ||
      options.upstreamTimeoutMs > 115_000)
  ) {
    throw new Error("invalid upstream deadline");
  }
  const {
    mode,
    credentials = {},
    upstreamBases = {},
    recordingPath,
    fixtures,
    classify,
    serve,
    appendRecording,
    intercept,
    ledger,
  } = options;
  if (mode !== "record" && mode !== "replay") {
    throw new Error(`unsupported mock proxy mode ${String(mode)}`);
  }
  if (mode === "record" && (intercept !== undefined || ledger !== undefined)) {
    throw new Error(
      "fault injection is replay-only; a recording is real traffic",
    );
  }
  if (mode === "record" && typeof recordingPath !== "string") {
    throw new Error("record mode requires a recording path");
  }
  if (mode !== "record" && options.spend !== undefined) {
    throw new Error("the spend guard is record-only; a replay spends nothing");
  }
  if (mode === "record" && appendRecording === undefined) {
    throw new Error("record mode requires an appendRecording sink");
  }
  if (mode === "replay" && fixtures === undefined) {
    throw new Error("replay mode requires loaded fixtures");
  }
  // Refused early here too; each forward checks its own destination again.
  for (const entry of options.providerWires ?? PROVIDER_WIRES) {
    if (forwardRoute(entry, upstreamBases[entry.provider]) === undefined) {
      throw new Error(
        `${entry.provider} signs its requests, so its upstream override must be a loopback address`,
      );
    }
  }
  // Validated above for record mode; the fallbacks are unreachable there and
  // replay mode never records.
  const recordingDestination = recordingPath ?? "";
  const appendRow =
    appendRecording ??
    (() => Promise.reject(new Error("no recording sink configured")));

  // Mutable so a resident watch session can hot-load regenerated fixtures
  // without restarting the server.
  let activeFixtures = fixtures;
  let handled = 0;
  const fallbacks = new Map<string, FallbackServe>();
  const mismatches: ReplayMismatch[] = [];
  const recordRefusals: string[] = [];
  const refuseRecord = (response: ServerResponse, message: string) => {
    recordRefusals.push(message);
    errorResponse(response, 500, message);
  };
  const failRecord = (
    response: ServerResponse,
    status: number,
    code: string,
    message = code,
  ) => {
    recordRefusals.push(code);
    if (!response.headersSent)
      response.setHeader("x-tokedex-recorder-refusal", code);
    errorResponse(response, status, message);
  };
  // Recording writes are serialized: concurrent cells would otherwise
  // interleave partial JSONL rows.
  let recordingChain: Promise<unknown> = Promise.resolve();
  const exchanges = new Set<Promise<void>>();

  const server = createServer((request, response) => {
    const exchange = (async () => {
      if (request.method === "GET" && request.url === "/healthz") {
        jsonResponse(response, 200, { ok: true, mode });
        return;
      }
      const url = new URL(request.url ?? "/", "http://localhost");
      const ledgerId = LEDGER_PATH.exec(url.pathname)?.[1];
      if (
        request.method === "GET" &&
        ledger !== undefined &&
        ledgerId !== undefined
      ) {
        jsonResponse(response, 200, ledger(ledgerId) ?? null);
        return;
      }
      const { deployment, pathname, upstreamHost } = parsePathTags(
        url.pathname,
      );
      url.pathname = pathname;
      // Recording forwards to a real provider with its real key: an untagged
      // request, classified by path alone, could reach another provider that
      // shares the path.
      if (mode === "record" && upstreamHost === undefined) {
        errorResponse(
          response,
          400,
          `record mode forwards only requests tagged with their upstream host (/_upstream/<host>${url.pathname})`,
        );
        return;
      }
      const matched = matchProviderWire(
        url,
        upstreamHost,
        options.providerWires,
      );
      if (request.method !== "POST" || matched === undefined) {
        errorResponse(
          response,
          404,
          `the mock provider serves no ${String(request.method)} ${url.pathname}`,
        );
        return;
      }
      const { entry, match } = matched;
      // A templated-slot wire records and classifies its template path, never a resolved value.
      if (entry.templatePath !== undefined) url.pathname = entry.templatePath(url.pathname);
      handled += 1;
      const rawBody = await readBody(request);
      let body: JsonRecord;
      try {
        const parsed: unknown = JSON.parse(rawBody);
        if (!isRecord(parsed)) throw new Error("not an object");
        body = parsed;
      } catch {
        errorResponse(response, 400, "request body is not valid JSON");
        return;
      }
      const model = entry.modelFrom(body, match);
      const key = classify(entry.wire, body);
      if (process.env.AA_MOCK_DEBUG === "1") {
        console.error(
          `[mock] ${entry.provider}/${entry.wire} key=${key ?? "<none>"} chars=${rawBody.length} items=[${debugInputShape(body.input)}] tools=[${debugToolNames(body.tools)}]`,
        );
      }

      if (mode === "replay") return replayRequest();
      return recordRequest();

      function replayRequest() {
        const fault = intercept?.({
          body,
          deployment,
          key,
          model,
          provider: entry.provider,
          stream: entry.streamRequested(body, match),
          wire: entry.wire,
        });
        if (replyImmediateFault(request, response, fault)) return;
        const { fixture, templated } = replayedFixture();
        if (templated === undefined) {
          errorResponse(
            response,
            501,
            `no mock fixture matches ${entry.provider}/${entry.wire}/${key ?? "<unclassified>"}`,
          );
          return;
        }
        trackReplayResponse(fixture, templated);
        replyFixture(
          request,
          response,
          entry,
          templated,
          fault,
          entry.streamRequested(body, match),
        );
      }

      function replayedFixture() {
        const fixture =
          key === undefined
            ? undefined
            : activeFixtures?.[
                fixtureId({ key, provider: entry.provider, wire: entry.wire })
              ];
        const templated =
          fixture === undefined
            ? undefined
            : serve({
                fixture,
                requestBody: body,
                requestChars: rawBody.length,
                requestedModel: String(model),
              });
        return { fixture, templated };
      }

      function trackReplayResponse(
        fixture: Fixture | undefined,
        templated: ServedResponse,
      ) {
        if (templated.fallbackFrom !== undefined && fixture !== undefined) {
          const served: FallbackServe = {
            fixture: fixtureId({
              key: fixture.key,
              provider: fixture.provider,
              wire: fixture.wire,
            }),
            requestedModel: String(model),
            servedModel: templated.fallbackFrom,
          };
          fallbacks.set(JSON.stringify(served), served);
        }
        if (templated.mismatch !== undefined && fixture !== undefined) {
          mismatches.push({
            fixture: fixtureId({
              key: fixture.key,
              provider: fixture.provider,
              wire: fixture.wire,
            }),
            reason: templated.mismatch,
            requestedModel: String(model),
          });
        }
      }

      async function recordRequest() {
        // Record mode. The caller must present exactly its placeholder
        // credential in this provider's auth shape; anything else - and
        // anything resembling a real key - aborts the exchange.
        if (entry.credentialLike(request.headers)) {
          refuseRecord(
            response,
            "the worker presented a provider-like credential; refusing to record",
          );
          return;
        }
        if (!entry.placeholderPresented(request.headers)) {
          refuseRecord(
            response,
            `the worker did not present the local placeholder credential for ${entry.provider}; refusing to record`,
          );
          return;
        }
        const apiKey = credentials[entry.credential];
        if (typeof apiKey !== "string" || apiKey === "") {
          refuseRecord(
            response,
            `no recorder credential loaded for ${entry.credential}`,
          );
          return;
        }
        // Read once: this destination is checked, signed for and sent to,
        // whatever the override map holds later.
        const route = forwardRoute(entry, upstreamBases[entry.provider]);
        if (route === undefined) {
          refuseRecord(
            response,
            `${entry.provider} signs its requests, so its upstream override must be a loopback address; refusing to record`,
          );
          return;
        }
        const refusal = beforeForwardRefusal();
        if (refusal !== undefined) {
          failRecord(response, 500, refusal);
          return;
        }
        return forwardRequest(apiKey, route);
      }

      function beforeForwardRefusal() {
        let refusal: string | undefined;
        try {
          const decision = options.beforeForward?.({
            provider: entry.provider,
            wire: entry.wire,
            requestModel: model,
            host: upstreamHost!,
            path: url.pathname,
            body,
          });
          if (decision !== undefined) {
            const code = decision.refuse;
            refusal =
              typeof code === "string" &&
              /^[a-z0-9-]{1,64}$/u.exec(code)?.[0] === code
                ? code
                : "before-forward-error";
          }
        } catch {
          refusal = "before-forward-error";
        }
        return refusal;
      }

      async function forwardRequest(apiKey: string, route: ForwardRoute) {
        const { destination: upstreamBase, sign, signingBase } = route;
        const ticket = await options.spend?.reserve({
          provider: entry.provider,
          wire: entry.wire,
          model,
          body,
          bodyBytes: Buffer.byteLength(rawBody),
        });
        if (ticket !== undefined && "refused" in ticket) {
          failRecord(response, 503, "spend-stop");
          return;
        }
        const reserved = ticket;
        // Settled exactly once: with the answer, or with no body when anything
        // after the reservation fails.
        let settled = false;
        const settle = async (status: number, answer: unknown) => {
          if (settled || ticket === undefined) return;
          settled = true;
          await ticket.settle(status, answer);
        };
        const recordedOrigin = entry.recordedOrigin ?? new URL(upstreamBase).origin;
        // Values a signer marks secret, such as a signature, scrubbed like the keys
        // from the recorded row and from the body returned to the gateway.
        const sensitive: string[] = [...(entry.sensitiveValues ?? [])];
        const scrubText = (text: string) =>
          [...sensitive].sort((a, b) => b.length - a.length).reduce((out, value) => out.split(value).join("[redacted]"), text);
        // A decoded string that still carries signing material once percent- or
        // base64-decoded is replaced whole; a literal one has the value cut out.
        const decodings = (text: string): string[] => {
          const decoded: string[] = [];
          try { decoded.push(decodeURIComponent(text)); } catch { /* not percent-encoded */ }
          if (/^[A-Za-z0-9+/_-]{8,}={0,2}$/u.test(text)) {
            decoded.push(Buffer.from(text, "base64").toString("utf8"), Buffer.from(text, "base64url").toString("utf8"));
          }
          return decoded;
        };
        const decodedHoldsSecret = (text: string) =>
          decodings(text).some((decoded) => sensitive.some((value) => decoded.includes(value)));
        const scrubString = (text: string) => decodedHoldsSecret(text) ? "[redacted]" : scrubText(text);
        // A signed stream skips the JSON scrub, so every string in its events,
        // keys included, gets the same percent- and base64-decoded check.
        const valueHoldsSecret = (value: unknown): boolean =>
          typeof value === "string" ? decodedHoldsSecret(value)
            : Array.isArray(value) ? value.some(valueHoldsSecret)
              : value !== null && typeof value === "object"
                ? Object.entries(value).some(([key, entry]) => decodedHoldsSecret(key) || valueHoldsSecret(entry))
                : false;
        const eventsHoldSecret = (text: string) => text.split(/\r?\n/u).some((line) => {
          if (!line.startsWith("data:")) return false;
          try { return valueHoldsSecret(JSON.parse(line.slice(5))); } catch { return false; }
        });
        const scrubValue = (value: unknown): unknown =>
          typeof value === "string" ? scrubString(value)
            : Array.isArray(value) ? value.map(scrubValue)
              : value !== null && typeof value === "object"
                ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [scrubString(key), scrubValue(entry)]))
                : value;
        const deadline = AbortSignal.timeout(
          options.upstreamTimeoutMs ?? 115_000,
        );
        let upstream: Response;
        try {
          const path = `${entry.resolvePath?.(url.pathname) ?? url.pathname}${url.search}`;
          const target = `${upstreamBase}${path}`;
          const sent = reservedRequestBody(ticket, body);
          // A signing wire signs these exact bytes, after the reservation's rewrite,
          // for its own upstream: a SigV4 scope names the region its host carries, so
          // a loopback stand-in for that host is only where the request is sent.
          const headers = sign === undefined
            ? { ...entry.authHeaders(apiKey, request.headers), "content-type": "application/json" }
            : await sign({ method: "POST", url: `${signingBase}${path}`, headers: { "content-type": "application/json" }, body: sent },
              credentials, (...values) => { sensitive.push(...values); });
          // Everything a signer sent is secret on every surface, even echoed back.
          if (sign !== undefined) {
            for (const name of ["authorization", "x-amz-date", "x-amz-security-token"]) {
              const value = headers[name];
              if (value !== undefined && value !== "") sensitive.push(value);
            }
          }
          upstream = await fetch(target, {
            method: "POST",
            redirect: "manual",
            signal: deadline,
            headers,
            body: sent,
          });
        } catch {
          await reportTransportFailure();
          return;
        }
        await recordResponse(upstream);

        async function reportTransportFailure() {
          const timedOut = deadline.aborted;
          try {
            await settle(502, undefined);
          } catch {
            failRecord(
              response,
              timedOut ? 502 : 500,
              timedOut ? "recorder-deadline" : "recorder-exchange-failure",
              timedOut
                ? "upstream-transport-failure"
                : "recorder-exchange-failure",
            );
            return;
          }
          failRecord(
            response,
            502,
            timedOut ? "recorder-deadline" : "upstream-transport-failure",
            "upstream-transport-failure",
          );
          return;
        }
        async function recordResponse(upstream: Response) {
          let upstreamComplete = false;
          try {
            const streaming = entry.streamRequested(body, match);
            const contentType =
              upstream.headers.get("content-type") ?? "application/json";
            // A slot-bearing wire's reply is buffered and scrubbed before anything sees it:
            // a provider that echoes the account must not hand it to the gateway either.
            const slotBearing = (entry.sensitiveValues ?? []).length > 0;
            const signed = sign !== undefined;
            const signedStream = signed && streaming && upstream.ok;
            const passThrough = streaming && !slotBearing && !signed;
            // An event stream is binary: its frames are read back as the
            // server-sent events they carry, and the gateway gets the frames.
            const frames =
              streaming && upstream.ok && entry.streamFraming === "aws-event-stream"
                ? new Uint8Array(await upstream.arrayBuffer())
                : undefined;
            // Stream bytes through untouched, accumulating the transcript on the side.
            const rawText =
              frames === undefined
                ? await upstreamResponseText(
                    upstream,
                    response,
                    passThrough,
                    contentType,
                  )
                : entry.wire === "converse"
                  ? awsEventStreamToConverse(frames)
                  : awsEventStreamToSse(frames);
            // Frames are handed on as they came, so nothing may be cut from them.
            if (
              frames !== undefined &&
              holdsSlotValue(
                `${rawText}\n${Buffer.from(frames).toString("latin1")}`,
                [...(entry.sensitiveValues ?? []), ...sensitive],
              )
            ) {
              throw new Error("a slot value or signing material is in the event stream");
            }
            const upstreamText = slotBearing ? scrubSlotValues(rawText, entry.sensitiveValues ?? []) : rawText;
            // An encoded echo survives the literal scrub: the exchange then fails whole,
            // with nothing recorded and nothing handed to the gateway.
            if (slotBearing && holdsSlotValue(upstreamText, entry.sensitiveValues ?? [])) {
              throw new Error("a slot value survived the reply scrub");
            }
            // A signed stream's events are handed on as text, so any trace of
            // its signing material, in any encoding, fails the exchange whole.
            if (signedStream && (holdsSlotValue(upstreamText, sensitive) || eventsHoldSecret(upstreamText))) {
              throw new Error("signing material is in the signed stream");
            }
            deadline.throwIfAborted();
            upstreamComplete = true;
            // A buffered signed exchange is JSON, scrubbed after decoding so an
            // escaped or encoded echo of its signing material cannot survive a
            // parse; a body that doesn't parse throws here, so nothing of it is
            // recorded, settled or returned.
            const signedBody = signed && !signedStream ? scrubValue(JSON.parse(upstreamText)) : undefined;
            // Only successful streamed responses carry SSE; failures are JSON.
            const { body: upstreamBody, reassemblyError } = signedBody === undefined
              ? parseUpstreamBody(entry.wire, upstreamText, streaming && upstream.ok)
              : { body: signedBody, reassemblyError: undefined };
            // A value split across stream events is whole only once reassembled: check
            // what the gateway will reassemble, and fail closed before anything leaves.
            if (slotBearing && holdsSlotValue(JSON.stringify(upstreamBody) ?? "", entry.sensitiveValues ?? [])) {
              throw new Error("a slot value survived in the reassembled reply");
            }
            // The recording sink owns redaction and the fail-closed sanitize pass;
            // every loaded key is redacted by value. Non-streaming exchanges
            // record before responding, so a completed exchange always has a
            // durable row.
            const appended = recordingChain.then(() =>
              appendRow(
                recordingDestination,
                {
                  timestamp: new Date().toISOString(),
                  method: "POST",
                  path: `${url.pathname}${url.search}`,
                  effective_upstream_origin: recordedOrigin,
                  provider: entry.provider,
                  wire: entry.wire,
                  scenario: key ?? null,
                  request_model: model ?? null,
                  request_body: body,
                  sent_request_body: reserved?.forward ?? body,
                  response_status: upstream.status,
                  response_body: upstreamBody,
                  ...(streaming ? { streamed: true } : {}),
                  ...(reassemblyError === undefined
                    ? {}
                    : { reassembly_error: reassemblyError }),
                },
                [...Object.values(credentials), ...sensitive],
              ),
            );
            // The chain must outlive a failed append: a rejected link would skip
            // every later exchange's write and 500 the rest of the session. This
            // exchange still awaits its own append, so a lost row fails loudly.
            recordingChain = appended.catch(() => undefined);
            await settle(
              upstream.status,
              reassemblyError === undefined ? upstreamBody : undefined,
            );
            await appended;
            if (!passThrough) {
              response.writeHead(upstream.status, {
                "content-type": contentType,
              });
              response.end(
                frames !== undefined
                  ? Buffer.from(frames)
                  : signedBody === undefined
                    ? upstreamText
                    : JSON.stringify(signedBody),
              );
            }
          } catch {
            const timedOut = !upstreamComplete && deadline.aborted;
            try {
              await settle(upstream.status, undefined);
            } catch {
              // Settlement is already marked attempted; report this exchange once.
            }
            failRecord(
              response,
              500,
              timedOut ? "recorder-deadline" : "recorder-exchange-failure",
              "recorder-exchange-failure",
            );
          }
        }
      }
    })().catch(() => {
      if (mode === "record")
        failRecord(response, 500, "recorder-exchange-failure");
      else errorResponse(response, 500, "recorder-exchange-failure");
    });
    exchanges.add(exchange);
    void exchange.finally(() => exchanges.delete(exchange));
  });

  // Never close an idle connection. A gateway runtime (workerd especially)
  // pools its outbound sockets and reuses one after an arbitrary gap between
  // cells; Node's 5 s default would close such a socket underneath it, and
  // the reused connection then fails as a peer reset the runtime reports as
  // a lost network connection. This double serves one short-lived local run,
  // so the client owns connection lifetime.
  server.keepAliveTimeout = 0;

  await new Promise<void>((resolveListening, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, resolveListening);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("mock provider could not determine its listening port");
  }

  return {
    origin: `http://127.0.0.1:${address.port}`,
    drain: async () => {
      await Promise.all([...exchanges]);
      await recordingChain;
    },
    requestCount: () => handled,
    takeFallbackServes: () => {
      const taken = [...fallbacks.values()];
      fallbacks.clear();
      return taken;
    },
    takeReplayMismatches: () => mismatches.splice(0),
    takeRecordRefusals: () => recordRefusals.splice(0),
    setFixtures: (next) => {
      activeFixtures = next;
    },
    close: () =>
      new Promise<void>((resolveClosed, reject) => {
        server.close((error) =>
          error ? reject(error) : resolveClosed(undefined),
        );
      }),
  };
}

export { startMockProxy };
export type {
  FallbackServe,
  FaultAction,
  InterceptedRequest,
  MockProxy,
  MockProxyOptions,
  ReplayMismatch,
  SpendCall,
  SpendGuard,
};
