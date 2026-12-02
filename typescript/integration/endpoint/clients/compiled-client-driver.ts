import {
  reviewRecord,
  isReviewRecord,
} from "./compiled-client-review-witness.ts";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { EPHEMERAL_REMOVE_OPTIONS } from "../config/paths.ts";
import { EndpointIntegrationError } from "../errors.ts";
import { startTarget } from "../targets/index.ts";
import { compiledClientRoute } from "../targets/compiled-client-routes.ts";
import { assertClientPins, readClientPins } from "./pins.ts";
import {
  CODEX_QUIET_ARGS,
  egressFailure,
  startEgressGuard,
} from "./codex-egress.ts";
import { runProcess, smokeEnvironment } from "./process.ts";
import { gitSha } from "./versions.ts";
import {
  CLIENT_REVIEW_FAILURE_CODES,
  clientReviewReportInstruction,
} from "./compiled-client-review-report.ts";
import type { ImageFact as ImageFactType } from "./compiled-client-review-witness.ts";

export type ImageFact = ImageFactType;
export type TurnRange = { start: number; end: number };
export type DriverObservation = {
  targetId: string;
  continuation?: boolean;
  toolCallIds?: readonly string[];
  toolResultIds: readonly string[];
  image?: ImageFact;
  imageFromLinkedToolResult?: boolean;
  cache?:
    readonly string[] | { keySha256?: string; retention?: string | undefined };
  model?: string | undefined;
  stream?: boolean;
  diffReadLinked?: boolean;
  imagePresent?: boolean;
  imageReadLinked?: boolean;
  historyRetained?: boolean;
};
export type DriverRoute = {
  publicModelId?: string;
  clientDialectId?: string;
  providerDialectId?: string;
};
export type ClientTurn = {
  client: string;
  reviewProfile: string;
  turn: number;
  output: string;
  sessionId: string | undefined;
  image: ImageFact;
  turnRange: TurnRange;
};
export type DriverTarget = {
  baseUrl: string;
  bearer: string;
  route?: DriverRoute;
  providerMode?: string;
  nativeObservations: DriverObservation[];
  sourceCommit?: string | undefined;
  compiledAuthority?: unknown;
  finishClientTurn?: (
    turn: number,
    validate: () => unknown,
  ) => Promise<unknown>;
  validateClientTurn?: (turn: ClientTurn) => unknown;
  clientFailureCode?: string;
  completed?: boolean;
  stop: () => Promise<void>;
};
export type DriverTargetOptions = {
  routeId: string;
  client: string;
  commitSha: string;
  fixtureDiffPath: string;
  fixtureDiffSha256: string;
  fixtureImagePath: string;
  fixtureImage: ImageFact;
  reviewProfile: string;
};
export type DriverRunOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  secrets?: string[];
  signal?: AbortSignal;
};
export type DriverRun = (
  command: string,
  args: string[],
  options: DriverRunOptions,
) => Promise<{ output: string }>;

const CLIENT_TURNS = Object.freeze([
  "COMPILED_REVIEW_TURN_1: Review the boundary-check diff and inspect the expected-output image with the permitted local tool. Report the defect; do not edit files.",
  "COMPILED_REVIEW_TURN_2: Explain the boundary case for your prior finding and suggest the smallest test; do not inspect files or edit.",
  "COMPILED_REVIEW_TURN_3: Summarize the prior finding and the image-only expected-output marker without rereading files; do not edit.",
]);
const TEXT_TOOLS_CLIENT_TURNS = Object.freeze([
  "COMPILED_REVIEW_TURN_1: Review the boundary-check diff with the permitted local tool. Report the defect; do not edit files.",
  "COMPILED_REVIEW_TURN_2: Explain the boundary case for your prior finding and suggest the smallest test; do not inspect files or edit.",
  "COMPILED_REVIEW_TURN_3: Summarize the prior finding without rereading files; do not edit.",
]);
const SYNTHETIC_REVIEW_SOURCE =
  "export function accepts(value: number) {\n  return value < 10;\n}\n";
const SYNTHETIC_REVIEW_DIFF = [
  "--- a/boundary-check.ts",
  "+++ b/boundary-check.ts",
  "@@",
  "-  return value < 10;",
  "+  return value <= 10;",
  "",
].join("\n");
const SYNTHETIC_REVIEW_DIFF_SHA256 = createHash("sha256")
  .update(SYNTHETIC_REVIEW_DIFF)
  .digest("hex");
const SYNTHETIC_IMAGE_ONLY_MARKER = "AA9";
const SYNTHETIC_TERMINAL_TEXT = Object.freeze([
  "Synthetic compiled review turn 1 complete.",
  "Synthetic compiled review turn 2 complete.",
  "Synthetic compiled review turn 3 complete.",
]);
const SYNTHETIC_IMAGE_VISIBLE_LABELS = Object.freeze([
  "VALUE|9|10",
  "ACCEPT|Y|N",
  SYNTHETIC_IMAGE_ONLY_MARKER,
]);
const SYNTHETIC_IMAGE_MIME = "image/png";
const SYNTHETIC_IMAGE_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAIAAAAAyCAIAAAAbXkTiAAABiElEQVR4nO2a0W3DMAxEM0Qn6Tjdf4+0QH8cEGKPEkXKzTv4SzqRlJ5DJ0YeT9SqR3cB7y4ANOsFwMfn189lTXb8d+R6KXGiuWyWUUYlrxJhvf5oLgAEatuRKwxgxZOVayXmyvh1NismAADwV5z11pELILrWrxwA9wTgH81pLcivPBpnrn4A/C8Ac56sXNGYKzXMrR01IusHwEkArFUPdC8ASrOaixAdB8BknI0A1hNcP4b2sqv02ZFTqc1fq8TRo+kZARDYux4tAQCqEQCaNXwIRz9iegPxZxWPkmWlhVaOA6B5PO2HmBInyxMd1z36TpVbU/EDYDj7FgCU9qLHP+3mUM4NAMmeBAD+0dRv0oe0L++cZ3QbAaDIkwDAD3rCJk/Im9UeAZDsAQAAALAVwHXEfzz6ntFsFLZSf6UHAHcGgOoFgGalvY6e8yAANKv0j1lgsAJAswDQLAA0a/J1tO/xnXWbu4MA0KwtLWgkAFgBoFlFADj6kQDQrI1fQ3nwKgJAs3gd3axvQzkgaqDebeoAAAAASUVORK5CYII=",
  "base64",
);
const SYNTHETIC_IMAGE_SHA256 = createHash("sha256")
  .update(SYNTHETIC_IMAGE_BYTES)
  .digest("hex");
const AGGREGATE_CLIENT_TIMEOUT_MS = 360_000;

function requiredSession(sessionId: string | undefined): string {
  if (sessionId === undefined)
    throw new EndpointIntegrationError(
      "compiled client fixture requires a resumable session identifier",
    );
  return sessionId;
}

function clientArguments(
  client: string,
  target: { baseUrl: string; route?: DriverRoute; providerMode?: string },
  sessionId: string | undefined,
  turn: number,
  fixture: { diffPath: string; imagePath: string },
  reviewProfile: string = "image",
) {
  if (reviewProfile !== "image" && reviewProfile !== "text-tools")
    throw new EndpointIntegrationError(
      `unsupported compiled client review profile ${reviewProfile}`,
    );
  const turns =
    reviewProfile === "image" ? CLIENT_TURNS : TEXT_TOOLS_CLIENT_TURNS;
  let prompt =
    turn === 0
      ? `${turns[turn]} Diff: ${fixture.diffPath}.${reviewProfile === "image" ? ` Image: ${fixture.imagePath}.` : ""}`
      : turns[turn];
  if (target.providerMode === "controller-owned-provider-transport")
    prompt += ` ${clientReviewReportInstruction(turn + 1, reviewProfile)}`;
  if (client === "codex") {
    const provider = [
      "-a",
      "never",
      "-s",
      "read-only",
      "-m",
      target.route?.publicModelId ?? "openai/gpt-5.6-luna",
      "-c",
      'model_provider="aa_compiled_fixture"',
      "-c",
      'model_providers.aa_compiled_fixture.name="AA compiled fixture"',
      "-c",
      `model_providers.aa_compiled_fixture.base_url="${target.baseUrl}/v1"`,
      "-c",
      'model_providers.aa_compiled_fixture.env_key="AA_ROUTER_MATRIX_KEY"',
      "-c",
      'model_providers.aa_compiled_fixture.wire_api="responses"',
      "-c",
      "model_providers.aa_compiled_fixture.request_max_retries=0",
      "-c",
      "model_providers.aa_compiled_fixture.stream_max_retries=0",
      "-c",
      'shell_environment_policy.exclude=["AA_ROUTER_MATRIX_KEY"]',
      ...CODEX_QUIET_ARGS,
    ];
    return turn === 0
      ? [
          ...provider,
          "exec",
          "--json",
          ...(reviewProfile === "image" ? ["--image", fixture.imagePath] : []),
          "--ignore-rules",
          "--ignore-user-config",
          "--skip-git-repo-check",
          prompt,
        ]
      : [
          ...provider,
          "exec",
          "resume",
          "--json",
          "--ignore-rules",
          "--ignore-user-config",
          "--skip-git-repo-check",
          requiredSession(sessionId),
          prompt,
        ];
  }
  if (client === "claude") {
    const common = [
      "--print",
      prompt,
      "--bare",
      "--disable-slash-commands",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--model",
      target.route?.publicModelId ?? "anthropic/claude-sonnet-5",
      "--output-format=stream-json",
      "--verbose",
      "--strict-mcp-config",
      "--permission-mode=dontAsk",
      "--tools",
      "Read",
      "--allowedTools",
      `Read(${fixture.diffPath})`,
      ...(reviewProfile === "image" ? [`Read(${fixture.imagePath})`] : []),
    ];
    return turn === 0
      ? [...common, "--session-id", requiredSession(sessionId)]
      : [...common, "--resume", requiredSession(sessionId)];
  }
  throw new EndpointIntegrationError(`unsupported compiled client ${client}`);
}

function clientEnvironment(client: string, target: DriverTarget, home: string) {
  return {
    ...smokeEnvironment(),
    AA_ROUTER_MATRIX_KEY: target.bearer,
    ANTHROPIC_AUTH_TOKEN: target.bearer,
    ANTHROPIC_BASE_URL: target.baseUrl,
    // Keeps Claude Code's background Haiku-model side requests bound to the
    // route's own admitted model instead of an upstream default the fixture
    // virtual key never allow-lists.
    ANTHROPIC_DEFAULT_HAIKU_MODEL:
      target.route?.publicModelId ?? "anthropic/claude-sonnet-5",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CONFIG_DIR: join(home, "claude"),
    CODEX_HOME: join(home, "codex"),
    HOME: home,
  };
}

function sessionIdFromCodex(output: string) {
  for (const line of output.split(/\r?\n/u)) {
    try {
      const event = reviewRecord(JSON.parse(line));
      if (
        event.type === "thread.started" &&
        typeof event.thread_id === "string"
      ) {
        return event.thread_id;
      }
    } catch {
      // Bounded process output can contain non-JSON progress lines.
    }
  }
  throw new EndpointIntegrationError(
    "compiled Codex fixture did not return a resumable session identifier",
  );
}

function sessionIdFromClaude(output: string) {
  for (const line of output.split(/\r?\n/u)) {
    try {
      const event = reviewRecord(JSON.parse(line));
      const sessionId = event.session_id ?? event.sessionId;
      if (typeof sessionId === "string") return sessionId;
    } catch {
      // Bounded process output can contain non-JSON progress lines.
    }
  }
  throw new EndpointIntegrationError(
    "compiled Claude fixture did not return a resumable session identifier",
  );
}

function parsedClientEvents(output: unknown) {
  if (typeof output !== "string") return [];
  return output.split(/\r?\n/u).flatMap((line) => {
    try {
      const event = reviewRecord(JSON.parse(line));
      return event !== null && typeof event === "object" ? [event] : [];
    } catch {
      return [];
    }
  });
}

function reviewContent(message: unknown): Record<string, unknown>[] {
  const content = reviewRecord(message).content;
  return Array.isArray(content) ? content.filter(isReviewRecord) : [];
}

function clientReviewTurnFacts(client: string, output: unknown) {
  const events = parsedClientEvents(output);
  const reports = events
    .filter((event) =>
      client === "codex"
        ? event.type === "item.completed" &&
          reviewRecord(event.item).type === "agent_message"
        : event.type === "result",
    )
    .map((event) =>
      client === "codex" ? reviewRecord(event.item).text : event.result,
    );
  const toolEvents =
    client === "codex"
      ? events.filter(
          (event) =>
            event.type === "item.completed" &&
            [
              "command_execution",
              "mcp_tool_call",
              "web_search",
              "file_change",
              "tool_call",
              "collab_agent_tool_call",
            ].some((type) => type === reviewRecord(event.item).type),
        )
      : events.flatMap((event) =>
          event.type === "assistant" &&
          Array.isArray(reviewRecord(event.message).content)
            ? reviewContent(event.message).filter(
                (part) => part.type === "tool_use",
              )
            : [],
        );
  const failedTools =
    client === "codex"
      ? toolEvents.filter(
          (event) =>
            reviewRecord(event.item).type === "command_execution" &&
            reviewRecord(event.item).exit_code !== 0,
        ).length
      : events.flatMap((event) =>
          event.type === "user" &&
          Array.isArray(reviewRecord(event.message).content)
            ? reviewContent(event.message).filter(
                (part) => part.type === "tool_result" && part.is_error === true,
              )
            : [],
        ).length;
  return Object.freeze({
    reportText:
      reports.length === 1 && typeof reports[0] === "string"
        ? reports[0]
        : undefined,
    toolActivityCount: toolEvents.length,
    failedTools,
  });
}

function assertCompletedClientTurn(
  client: string,
  output: string,
  sessionId: string | undefined,
  expectedText?: string | undefined,
) {
  const events = parsedClientEvents(output);
  if (
    events.some(
      (event) => event.type === "error" || event.type === "turn.failed",
    )
  ) {
    throw new EndpointIntegrationError(
      `compiled ${client} fixture returned a failed terminal event`,
    );
  }
  const completed =
    client === "codex"
      ? events.some((event) => event.type === "turn.completed")
      : events.some(
          (event) =>
            event.type === "result" &&
            (event.subtype === undefined || event.subtype === "success"),
        );
  if (!completed) {
    throw new EndpointIntegrationError(
      `compiled ${client} fixture did not return a completed terminal event`,
    );
  }
  const terminalText = events
    .filter((event) =>
      client === "codex"
        ? event.type === "item.completed" &&
          reviewRecord(event.item).type === "agent_message"
        : event.type === "result",
    )
    .flatMap((event) => {
      if (client === "codex") {
        // Codex 0.152.0 reports assistant output on item.text.  A nested
        // content shape or terminal echo does not prove the client completed.
        const text = reviewRecord(event.item).text;
        return typeof text === "string" ? [text] : [];
      }
      return typeof event.result === "string" ? [event.result] : [];
    })
    .join("\n");
  if (
    typeof expectedText === "string" &&
    !terminalText.includes(expectedText)
  ) {
    throw new EndpointIntegrationError(
      `compiled ${client} fixture terminal output did not retain its turn text`,
    );
  }
  const returnedSession =
    client === "codex"
      ? sessionIdFromCodex(output)
      : sessionIdFromClaude(output);
  if (returnedSession !== sessionId) {
    throw new EndpointIntegrationError(
      `compiled ${client} fixture terminal output changed its session identity`,
    );
  }
}

function assertClosedReceipt({
  client,
  route,
  image,
  observations,
  reviewProfile = "image",
  sessionId,
  turnRanges,
}: {
  client: string;
  route?: DriverRoute | undefined;
  image: ImageFact;
  observations: DriverObservation[];
  reviewProfile?: string;
  sessionId: string | undefined;
  turnRanges: TurnRange[];
}) {
  if (reviewProfile !== "image" && reviewProfile !== "text-tools") {
    throw new EndpointIntegrationError(
      "compiled client receipt has an unknown review profile",
    );
  }
  if (
    !Array.isArray(observations) ||
    observations.length < CLIENT_TURNS.length
  ) {
    throw new EndpointIntegrationError(
      "compiled client fixture did not produce one native observation per user turn",
    );
  }
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    throw new EndpointIntegrationError(
      "compiled client fixture did not retain one returned session across turns",
    );
  }
  const expectedTarget =
    route?.providerDialectId ??
    (client === "claude" ? "anthropic.messages" : "openai.responses");
  if (
    observations.some((observation) => observation.targetId !== expectedTarget)
  ) {
    throw new EndpointIntegrationError(
      "compiled client fixture observed a native target outside its reviewed dialect",
    );
  }
  if (
    !Array.isArray(turnRanges) ||
    turnRanges.length !== CLIENT_TURNS.length ||
    turnRanges.some(({ end, start }) => end <= start) ||
    !turnRanges.every(
      ({ end, start }, turn) =>
        end - start === (client === "claude" ? [3, 1, 1] : [2, 1, 1])[turn],
    ) ||
    observations.length !== (client === "claude" ? 5 : 4)
  ) {
    throw new EndpointIntegrationError(
      "compiled client fixture exceeded its bounded native request sequence",
    );
  }
  if (
    turnRanges
      .slice(1)
      .some(
        ({ end, start }) =>
          !observations
            .slice(start, end)
            .some((observation) => observation.continuation === true),
      )
  ) {
    throw new EndpointIntegrationError(
      "compiled client fixture resumed without prior native fixture state",
    );
  }
  const toolCallIds = new Set(
    observations.flatMap((observation) => observation.toolCallIds),
  );
  const toolResultIds = observations.flatMap(
    (observation) => observation.toolResultIds,
  );
  if (
    toolCallIds.size === 0 ||
    !toolResultIds.some((identifier) => toolCallIds.has(identifier))
  ) {
    throw new EndpointIntegrationError(
      "compiled client fixture did not preserve a native tool call/result linkage",
    );
  }
  const hasExactImage = (observation: DriverObservation) =>
    observation.image?.mime === SYNTHETIC_IMAGE_MIME &&
    observation.image.sha256 === image.sha256 &&
    observation.image.bytes === image.bytes;
  if (reviewProfile === "image" && !observations.some(hasExactImage)) {
    throw new EndpointIntegrationError(
      "compiled client fixture did not carry the synthetic image bytes to native upstream",
    );
  }
  if (
    client === "codex" &&
    (route === undefined || route.clientDialectId === route.providerDialectId)
  ) {
    const cache = observations.map((observation) => observation.cache);
    if (
      cache.some(
        (value) =>
          value === undefined ||
          !isReviewRecord(value) ||
          typeof value.keySha256 !== "string" ||
          value.keySha256.length !== 64,
      ) ||
      new Set(
        cache.map((value) =>
          isReviewRecord(value) ? value.keySha256 : undefined,
        ),
      ).size !== 1
    ) {
      throw new EndpointIntegrationError(
        "compiled Codex fixture did not retain its prompt cache carrier through replay",
      );
    }
  }
  if (
    reviewProfile === "image" &&
    client === "claude" &&
    !observations.some(
      (observation) =>
        observation.continuation === true &&
        observation.imageFromLinkedToolResult === true &&
        hasExactImage(observation),
    )
  ) {
    throw new EndpointIntegrationError(
      "compiled Claude fixture did not carry image bytes in the matching Read result",
    );
  }
}

async function writeSyntheticImageFixture(root: string) {
  const fixtureRoot = await mkdtemp(join(root, "compiled-client-image-"));
  const imagePath = join(fixtureRoot, "expected-output.png");
  const sourcePath = join(fixtureRoot, "boundary-check.ts");
  const diffPath = join(fixtureRoot, "boundary-check.diff");
  await Promise.all([
    writeFile(diffPath, SYNTHETIC_REVIEW_DIFF, { mode: 0o600 }),
    writeFile(imagePath, SYNTHETIC_IMAGE_BYTES, { mode: 0o600 }),
    writeFile(sourcePath, SYNTHETIC_REVIEW_SOURCE, { mode: 0o600 }),
  ]);
  return Object.freeze({
    bytes: SYNTHETIC_IMAGE_BYTES.byteLength,
    diffPath,
    diffSha256: SYNTHETIC_REVIEW_DIFF_SHA256,
    fixtureRoot,
    imagePath,
    mime: SYNTHETIC_IMAGE_MIME,
    sha256: SYNTHETIC_IMAGE_SHA256,
    sourcePath,
  });
}

/**
 * The executable path for the separately authorized pinned-client run. Tests
 * inject both the process runner and target starter, so this module itself
 * never invokes an ambient client binary or provider.
 */
async function runCompiledClientThreeTurns({
  client,
  routeId = `${client}-native`,
  reviewProfile = "image",
  command,
  commitSha = undefined,
  aggregateTimeoutMs = AGGREGATE_CLIENT_TIMEOUT_MS,
  resolveCommit = gitSha,
  temporaryRoot,
  run = runProcess,
  start = startTarget,
}: {
  client: string;
  routeId?: string;
  reviewProfile?: string;
  command: string;
  commitSha?: string;
  aggregateTimeoutMs?: number;
  resolveCommit?: () => Promise<string>;
  temporaryRoot: string;
  run?: DriverRun;
  start?: (
    kind: "compiled-client",
    options: DriverTargetOptions,
  ) => Promise<DriverTarget>;
}) {
  if (compiledClientRoute(routeId).client !== client) {
    throw new EndpointIntegrationError(
      "compiled client route belongs to another client",
    );
  }
  if (!["image", "text-tools"].includes(reviewProfile))
    throw new EndpointIntegrationError(
      "compiled client fixture has an unknown review profile",
    );
  const verifiedCommit = await resolveCommit();
  if (commitSha !== undefined && commitSha !== verifiedCommit) {
    throw new EndpointIntegrationError(
      "compiled client fixture source commit differs from the verified checkout",
    );
  }
  const sourceCommit = verifiedCommit;
  let home;
  let image: Awaited<ReturnType<typeof writeSyntheticImageFixture>> | undefined;
  let target: DriverTarget | undefined;
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), aggregateTimeoutMs);
  try {
    home = await mkdtemp(join(temporaryRoot, `${client}-compiled-client-`));
    await Promise.all([
      mkdir(join(home, "claude"), { mode: 0o700 }),
      mkdir(join(home, "codex"), { mode: 0o700 }),
    ]);
    const version = await run(command, ["--version"], {
      env: {
        ...smokeEnvironment(),
        CLAUDE_CONFIG_DIR: join(home, "claude"),
        CODEX_HOME: join(home, "codex"),
        HOME: home,
      },
      signal: controller.signal,
    });
    const pinClient = client === "codex" ? "codex" : "claude";
    assertClientPins(
      { [pinClient]: version.output.trim() },
      await readClientPins(),
    );
    image = await writeSyntheticImageFixture(temporaryRoot);
    target = await start("compiled-client", {
      routeId,
      client,
      commitSha: sourceCommit,
      fixtureDiffPath: image.diffPath,
      fixtureDiffSha256: image.diffSha256,
      fixtureImagePath: image.imagePath,
      fixtureImage: Object.freeze({
        bytes: image.bytes,
        mime: image.mime,
        sha256: image.sha256,
      }),
      reviewProfile,
    });
    const controlled =
      target.providerMode === "controller-owned-provider-transport";
    if (
      controlled &&
      (typeof target.finishClientTurn !== "function" ||
        typeof target.validateClientTurn !== "function")
    ) {
      throw new EndpointIntegrationError(
        "controlled client target lacks its reviewed turn oracle",
      );
    }
    let sessionId: string | undefined =
      client === "claude" ? randomUUID() : undefined;
    const turnRanges: TurnRange[] = [];
    for (let turn = 0; turn < CLIENT_TURNS.length; turn += 1) {
      const start = target.nativeObservations.length;
      const egress =
        client === "codex" ? await startEgressGuard(target.baseUrl) : undefined;
      let result;
      try {
        const args = clientArguments(
          client,
          target,
          sessionId,
          turn,
          image,
          reviewProfile,
        );
        if (!args.every((argument) => typeof argument === "string"))
          throw new EndpointIntegrationError(
            "compiled client turn arguments are incomplete",
          );
        result = await run(command, args, {
          cwd: image.fixtureRoot,
          env: {
            ...clientEnvironment(client, target, home),
            ...egress?.environment,
          },
          secrets: [target.bearer],
          signal: controller.signal,
        });
      } finally {
        await egress?.stop();
      }
      const escaped =
        egress === undefined
          ? undefined
          : egressFailure("Codex", egress.attempts());
      if (escaped !== undefined) throw new EndpointIntegrationError(escaped);
      if (client === "codex") {
        const returnedSessionId = sessionIdFromCodex(result.output);
        if (sessionId !== undefined && returnedSessionId !== sessionId) {
          throw new EndpointIntegrationError(
            "compiled Codex fixture returned a session different from its resumed session",
          );
        }
        sessionId = returnedSessionId;
      }
      if (client === "claude") {
        if (sessionIdFromClaude(result.output) !== sessionId) {
          throw new EndpointIntegrationError(
            "compiled Claude fixture returned a session different from its resumed session",
          );
        }
      }
      assertCompletedClientTurn(
        client,
        result.output,
        sessionId,
        controlled ? undefined : SYNTHETIC_TERMINAL_TEXT[turn],
      );
      const turnRange = Object.freeze({
        end: target.nativeObservations.length,
        start,
      });
      turnRanges.push(turnRange);
      if (controlled) {
        const validate = target.validateClientTurn;
        const finish = target.finishClientTurn;
        if (validate === undefined || finish === undefined)
          throw new EndpointIntegrationError(
            "controlled client target lacks its reviewed turn oracle",
          );
        const currentImage = image;
        try {
          await finish(turn + 1, () =>
            validate(
              Object.freeze({
                client,
                reviewProfile,
                turn: turn + 1,
                output: result.output,
                sessionId,
                image: Object.freeze({
                  bytes: currentImage.bytes,
                  mime: currentImage.mime,
                  sha256: currentImage.sha256,
                }),
                turnRange,
              }),
            ),
          );
        } catch {
          throw new EndpointIntegrationError(
            target.clientFailureCode !== undefined &&
              CLIENT_REVIEW_FAILURE_CODES.includes(target.clientFailureCode)
              ? target.clientFailureCode
              : "controlled client review rejected",
          );
        }
      }
    }
    if (controlled) {
      if (target.completed !== true)
        throw new EndpointIntegrationError(
          "controlled client case did not complete its reviewed oracles",
        );
    } else
      assertClosedReceipt({
        client,
        route: target.route,
        image,
        observations: target.nativeObservations,
        reviewProfile,
        sessionId,
        turnRanges,
      });
    return Object.freeze({
      ...(controlled ? { scope: "controller-owned-client-review" } : {}),
      client,
      reviewProfile,
      image: { bytes: image.bytes, mime: image.mime, sha256: image.sha256 },
      nativeObservations: target.nativeObservations,
      sourceCommit: target.sourceCommit,
      compiledAuthority: target.compiledAuthority,
      ...(target.route === undefined ? {} : { route: target.route }),
      sessionId,
      turns: CLIENT_TURNS.length,
    });
  } finally {
    clearTimeout(deadline);
    controller.abort();
    await Promise.all([
      ...(home === undefined ? [] : [rm(home, EPHEMERAL_REMOVE_OPTIONS)]),
      ...(image === undefined
        ? []
        : [rm(image.fixtureRoot, EPHEMERAL_REMOVE_OPTIONS)]),
      ...(target === undefined ? [] : [target.stop()]),
    ]);
  }
}

export {
  CLIENT_TURNS,
  TEXT_TOOLS_CLIENT_TURNS,
  assertCompletedClientTurn,
  SYNTHETIC_IMAGE_ONLY_MARKER,
  SYNTHETIC_TERMINAL_TEXT,
  SYNTHETIC_REVIEW_DIFF,
  SYNTHETIC_REVIEW_DIFF_SHA256,
  SYNTHETIC_IMAGE_VISIBLE_LABELS,
  SYNTHETIC_IMAGE_MIME,
  SYNTHETIC_IMAGE_SHA256,
  assertClosedReceipt,
  clientArguments,
  clientReviewTurnFacts,
  runCompiledClientThreeTurns,
  sessionIdFromClaude,
  sessionIdFromCodex,
  writeSyntheticImageFixture,
};
