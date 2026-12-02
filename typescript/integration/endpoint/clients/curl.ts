import { isRecord } from "./types.ts";
import { CAPTURE_PLAN_ENV, captureBody } from "../mock/capture-parameters.ts";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  foldMarkerText,
  ONE_SHOT_MARKER,
  REPLAY_MARKER,
  REPLAY_QUESTION,
} from "../config/markers.ts";
import { EPHEMERAL_REMOVE_OPTIONS, INTEGRATION_ROOT } from "../config/paths.ts";
import { PROCESS_TIMEOUT_MS } from "../config/timeouts.ts";
import { MatrixError } from "../errors.ts";
import {
  NON_AGENT_OUTPUT_TOKENS,
  continuationBody,
  endpointUrl,
  firstReplayBody,
  oneShotBody,
  secondReplayBody,
  textFrom,
  withReasoningEffort,
} from "../scenarios/bodies.ts";
import { routeEvidence } from "../scenarios/route-evidence.ts";
import {
  ENCRYPTED_REASONING_INCLUDE_SCENARIO,
  assertEncryptedReasoningInclude,
  encryptedReasoningIncludeBody,
} from "../scenarios/encrypted-reasoning-include.ts";
import {
  reasoningToolExpectation,
  reasoningToolTurn,
} from "../scenarios/reasoning-tool.ts";
import { runProcess, smokeEnvironment } from "./process.ts";
import type { ExecutionContext, MatrixCell } from "./types.ts";
import type { ProbeResponse } from "../run/types.ts";
function parseHeaders(raw: string) {
  const blocks = raw
    .trim()
    .split(/\r?\n\r?\n/u)
    .filter(Boolean);
  const lines = (blocks.at(-1) ?? "").split(/\r?\n/u);
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const separator = line.indexOf(":");
    if (separator > 0)
      headers[line.slice(0, separator).toLowerCase()] = line
        .slice(separator + 1)
        .trim();
  }
  return headers;
}

function curlHeaderLines(requestHeaders: Record<string, string>) {
  return Object.entries(requestHeaders).map(([name, value]) => {
    if (!/^[a-z0-9-]+$/u.test(name) || /[\r\n]/u.test(value)) {
      throw new MatrixError("configured endpoint header is unsafe");
    }
    const escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    return `header = "${name}: ${escaped}"`;
  });
}

async function curlJson({
  baseUrl,
  apiKey,
  protocol,
  body,
  fidelity,
  requestHeaders,
  routerTarget,
  temporaryRoot,
  signal,
}: Pick<
  ExecutionContext,
  | "baseUrl"
  | "apiKey"
  | "requestHeaders"
  | "routerTarget"
  | "temporaryRoot"
  | "signal"
> & { protocol: string; body: Record<string, unknown>; fidelity: string }) {
  const requestRoot = await mkdtemp(join(temporaryRoot, "curl-"));
  const configPath = join(requestRoot, "curl.conf");
  const bodyPath = join(requestRoot, "request.json");
  const responsePath = join(requestRoot, "response.json");
  const headersPath = join(requestRoot, "headers.txt");
  try {
    const headerLines = curlHeaderLines(requestHeaders);
    await writeFile(
      configPath,
      [
        "silent",
        "show-error",
        ...headerLines,
        'header = "content-type: application/json"',
        ...(routerTarget
          ? [`header = "x-tokedex-fidelity-policy: ${fidelity}"`]
          : []),
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    await writeFile(bodyPath, JSON.stringify(body), { mode: 0o600 });
    const result = await runProcess(
      "curl",
      [
        "--config",
        configPath,
        "--request",
        "POST",
        "--data-binary",
        `@${bodyPath}`,
        "--dump-header",
        headersPath,
        "--output",
        responsePath,
        "--write-out",
        "%{http_code}",
        endpointUrl(baseUrl, protocol),
      ],
      {
        cwd: INTEGRATION_ROOT,
        env: smokeEnvironment(),
        processTimeoutMs: PROCESS_TIMEOUT_MS,
        secrets: [apiKey],
        signal,
      },
    );
    const status = Number.parseInt(result.output.trim().slice(-3), 10);
    const responseText = await readFile(responsePath, "utf8");
    const headers = parseHeaders(await readFile(headersPath, "utf8"));
    let payload: Record<string, unknown> | undefined;
    try {
      const parsed = JSON.parse(responseText);
      payload = isRecord(parsed) ? parsed : undefined;
    } catch {
      payload = undefined;
    }
    return { status, headers, payload, responseText };
  } finally {
    await rm(requestRoot, EPHEMERAL_REMOVE_OPTIONS);
  }
}

function assertLiveResponse(
  response: ProbeResponse,
  cell: Pick<MatrixCell, "fidelity">,
  {
    allowLocalProvider = false,
    routerTarget = true,
    fidelityEcho,
  }: Pick<
    ExecutionContext,
    "allowLocalProvider" | "routerTarget" | "fidelityEcho"
  > = {},
) {
  if (response.status !== 200)
    throw new MatrixError(
      `HTTP ${response.status}: ${response.responseText.slice(-2000)}`,
      { response },
    );
  const route = routeEvidence(response);
  if (
    routerTarget &&
    (!route.provider || !route.provider_model || !route.deployment)
  )
    throw new MatrixError(
      "successful inference response omitted live route headers",
      { response },
    );
  if (routerTarget && route.local_provider !== undefined && !allowLocalProvider)
    throw new MatrixError(
      `${route.local_provider} provider response is invalid live evidence`,
      { response },
    );
  const echo =
    fidelityEcho === undefined ? cell.fidelity : fidelityEcho(route.deployment);
  if (routerTarget && echo === undefined)
    throw new MatrixError(
      `served by deployment ${route.deployment ?? "<missing>"}, which the route cannot pick`,
      { response },
    );
  if (routerTarget && route.fidelity_policy !== echo)
    throw new MatrixError(
      `gateway echoed fidelity ${route.fidelity_policy ?? "<missing>"}`,
      { response },
    );
  return routerTarget ? route : undefined;
}

// OpenAI's SDKs type both usage details objects as required on a Responses
// `ResponseUsage` and read them without a guard, so every successful Responses
// body from the router must carry them whichever provider served it.
function assertResponsesUsageDetails(
  response: ProbeResponse,
  protocol: string,
) {
  if (protocol !== "responses") return;
  const usage = response.payload?.["usage"];
  if (!isRecord(usage)) return;
  for (const [field, count] of [
    ["input_tokens_details", "cached_tokens"],
    ["output_tokens_details", "reasoning_tokens"],
  ] as const) {
    const details = usage[field];
    if (!isRecord(details) || typeof details[count] !== "number")
      throw new MatrixError(`Responses usage omitted ${field}.${count}`, {
        response,
      });
  }
}

async function executeCurlScenario(
  cell: MatrixCell,
  context: ExecutionContext,
) {
  const assertResponse = (response: ProbeResponse) => {
    const route = assertLiveResponse(response, cell, {
      allowLocalProvider: context.allowLocalProvider === true,
      routerTarget: context.routerTarget !== false,
      ...(context.fidelityEcho === undefined
        ? {}
        : { fidelityEcho: context.fidelityEcho }),
    });
    if (context.routerTarget !== false)
      assertResponsesUsageDetails(response, cell.protocol);
    return route;
  };
  const capture =
    process.env[CAPTURE_PLAN_ENV] === undefined
      ? undefined
      : JSON.parse(process.env[CAPTURE_PLAN_ENV]!);
  if (
    capture &&
    (capture.cellId !== cell.id || cell.scenario !== "non-agent-one-shot")
  )
    throw new MatrixError("capture plan does not match one-shot cell");
  const request = (body: Record<string, unknown>) =>
    curlJson({
      baseUrl: context.baseUrl,
      apiKey: context.apiKey,
      protocol: cell.protocol,
      body: capture
        ? captureBody(cell.protocol, body, capture.atom[3])
        : withReasoningEffort(cell, body, context.reasoningEffort),
      fidelity: cell.fidelity,
      requestHeaders: context.requestHeaders,
      routerTarget: context.routerTarget,
      temporaryRoot: context.temporaryRoot,
      signal: context.signal,
    });
  if (cell.scenario === "agent-tool-turn") {
    if (cell.protocol !== "chat-completions")
      throw new MatrixError("curl tool replay requires native Chat");
    const responses: ProbeResponse[] = [];
    const assertions = await reasoningToolTurn(
      cell.slug,
      async (body) => {
        const response = await request(body);
        assertResponse(response);
        responses.push(response);
        return response.payload ?? {};
      },
      reasoningToolExpectation(cell, context.reasoningEffort),
    );
    return {
      assertions,
      route: assertResponse(responses[1]),
      routes: responses.map(assertResponse),
      statuses: responses.map((response) => response.status),
    };
  }
  if (cell.scenario === ENCRYPTED_REASONING_INCLUDE_SCENARIO) {
    if (!context.allowLocalProvider)
      throw new MatrixError(
        "synthetic include contract requires mocked transport",
      );
    const response = await request(encryptedReasoningIncludeBody(cell.slug));
    const route = assertResponse(response);
    return {
      assertions: assertEncryptedReasoningInclude(response),
      route,
      statuses: [response.status],
    };
  }
  if (cell.scenario === "non-agent-one-shot") {
    const response = await request(oneShotBody(cell));
    const route = assertResponse(response);
    if (
      !foldMarkerText(textFrom(cell.protocol, response.payload)).includes(
        ONE_SHOT_MARKER,
      )
    )
      throw new MatrixError("one-shot semantic marker was absent", {
        response,
      });
    return {
      assertions: { semantic_marker: true, turns: 1 },
      route,
      statuses: [response.status],
    };
  }
  if (cell.scenario === "non-agent-transcript-replay") {
    const first = await request(firstReplayBody(cell));
    const firstRoute = assertResponse(first);
    const second = await request(secondReplayBody(cell, first.payload));
    const secondRoute = assertResponse(second);
    if (
      !foldMarkerText(textFrom(cell.protocol, second.payload))
        .toLowerCase()
        .includes(REPLAY_MARKER)
    )
      throw new MatrixError(
        "transcript replay did not preserve the earlier code",
        { response: second },
      );
    return {
      assertions: { semantic_marker: true, turns: 2 },
      route: secondRoute,
      routes: [firstRoute, secondRoute],
      statuses: [first.status, second.status],
    };
  }
  const first = await request(continuationBody(cell));
  const firstRoute = assertResponse(first);
  const responseId = first.payload?.id;
  if (typeof responseId !== "string")
    throw new MatrixError("stored Responses turn omitted an id", {
      response: first,
    });
  const second = await request({
    model: cell.slug,
    input: REPLAY_QUESTION,
    max_output_tokens: NON_AGENT_OUTPUT_TOKENS,
    previous_response_id: responseId,
    store: true,
  });
  const secondRoute = assertResponse(second);
  if (
    !foldMarkerText(textFrom(cell.protocol, second.payload))
      .toLowerCase()
      .includes(REPLAY_MARKER)
  )
    throw new MatrixError(
      "native continuation did not preserve earlier state",
      { response: second },
    );
  return {
    assertions: { native_continuation: true, semantic_marker: true, turns: 2 },
    route: secondRoute,
    routes: [firstRoute, secondRoute],
    statuses: [first.status, second.status],
  };
}

export { assertLiveResponse, curlHeaderLines, executeCurlScenario };
