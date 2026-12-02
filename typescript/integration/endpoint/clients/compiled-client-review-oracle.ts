import { isReviewRecord } from "./compiled-client-review-witness.ts";
import { parseClientReviewReport } from "./compiled-client-review-report.ts";
import { observeClientReviewNativeRequest } from "./compiled-client-review-witness.ts";
import { createClientReviewResponseObserver } from "./compiled-client-review-response.ts";
import {
  clientReviewTurnFacts,
  SYNTHETIC_IMAGE_ONLY_MARKER,
  SYNTHETIC_IMAGE_SHA256,
  SYNTHETIC_REVIEW_DIFF_SHA256,
} from "./compiled-client-driver.ts";
import { startControlledCompiledClientTarget } from "../targets/compiled-client.ts";
import type {
  ReviewFixture,
  ImageFact,
} from "./compiled-client-review-witness.ts";
import type { TurnRange } from "./compiled-client-driver.ts";

function reject(code: string): never {
  const error = Object.assign(new Error(code), { code });
  throw error;
}

async function boundedRequestBody(request: Request) {
  const reader = request.clone().body?.getReader();
  if (reader === undefined) reject("client-native-evidence-invalid");
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.byteLength;
      if (bytes > 2_000_000) {
        void reader.cancel().catch(() => undefined);
        reject("client-native-evidence-invalid");
      }
      chunks.push(Buffer.from(item.value));
    }
    return Buffer.concat(chunks);
  } finally {
    reader.releaseLock();
  }
}

export type ReviewObservation = ReturnType<
  typeof observeClientReviewNativeRequest
> & { targetId: string; stream: boolean };
/** Concrete review oracle. Expected answers are trusted fixture facts, never prompt text.
 * */
export function createClientReviewOracle({
  client,
  route,
  fixture,
  profile = "image",
  nativeObservations = [],
}: {
  client: string;
  route: { client: string; providerDialectId: string; upstreamModelId: string };
  fixture: ReviewFixture;
  profile?: string;
  nativeObservations?: ReviewObservation[];
}) {
  if (
    route.client !== client ||
    !["codex", "claude"].includes(client) ||
    nativeObservations.length !== 0 ||
    fixture.diffSha256 !== SYNTHETIC_REVIEW_DIFF_SHA256 ||
    (profile !== "image" && profile !== "text-tools") ||
    (profile === "image" &&
      (fixture.image.sha256 !== SYNTHETIC_IMAGE_SHA256 ||
        fixture.image.bytes !== 449 ||
        fixture.image.mime !== "image/png"))
  )
    throw new Error(
      "client review oracle requires the exact reviewed fixture and fresh route",
    );
  const responses = createClientReviewResponseObserver(route.providerDialectId);
  const priorReports: string[] = [];
  let completedTurns = 0;
  let end = 0;
  let sessionId: string | undefined;
  let firstEvidence = false;
  return Object.freeze({
    nativeObservations,
    wrapNativeResponse: responses.wrap,
    async observeNativeRequest(request: Request) {
      const url = new URL(request.url);
      if (request.method !== "POST") reject("client-native-evidence-invalid");
      const bytes = await boundedRequestBody(request);
      let body: unknown;
      try {
        body = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        reject("client-native-evidence-invalid");
      }
      if (!isReviewRecord(body)) reject("client-native-evidence-invalid");
      const google = route.providerDialectId === "google.generate-content";
      const stream = google
        ? url.href.endsWith(":streamGenerateContent?alt=sse")
        : body.stream === true;
      const expectedUrl = google
        ? `https://generativelanguage.googleapis.com/v1beta/models/${route.upstreamModelId}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`
        : route.providerDialectId === "anthropic.messages"
          ? "https://api.anthropic.com/v1/messages"
          : route.providerDialectId === "openai.responses"
            ? "https://api.openai.com/v1/responses"
            : "https://api.openai.com/v1/chat/completions";
      if (
        url.href !== expectedUrl ||
        (!google && body.model !== route.upstreamModelId)
      )
        reject("client-native-evidence-invalid");
      let facts;
      try {
        facts = observeClientReviewNativeRequest({
          body,
          providerDialectId: route.providerDialectId,
          fixture,
          expectedPreviousResponseId: responses.lastResponseId,
          priorReports,
          model: route.upstreamModelId,
          profile,
          stream,
        });
      } catch {
        reject("client-native-evidence-invalid");
      }
      nativeObservations.push(
        Object.freeze({ ...facts, targetId: route.providerDialectId, stream }),
      );
    },
    validateClientTurn(value: {
      client: string;
      turn: number;
      reviewProfile: string;
      sessionId: string | undefined;
      turnRange?: TurnRange;
      output: string;
    }) {
      if (
        value.client !== client ||
        value.turn !== completedTurns + 1 ||
        value.turn > 3 ||
        value.reviewProfile !== profile ||
        typeof value.sessionId !== "string" ||
        value.sessionId.length === 0 ||
        (sessionId !== undefined && value.sessionId !== sessionId) ||
        value.turnRange?.start !== end ||
        value.turnRange.end !== nativeObservations.length ||
        value.turnRange.end <= end
      )
        reject("client-review-history-invalid");
      const process = clientReviewTurnFacts(client, value.output);
      const report = parseClientReviewReport(
        process.reportText,
        value.turn,
        profile,
      );
      if (
        report.boundary.input !== 10 ||
        report.boundary.before !== false ||
        report.boundary.after !== true ||
        report.boundary.expected !== false ||
        (profile === "image" &&
          report.imageMarker !== SYNTHETIC_IMAGE_ONLY_MARKER) ||
        (value.turn === 2 &&
          (report.test?.input !== 10 || report.test?.expected !== false))
      )
        reject("client-review-semantics-invalid");
      if (
        process.failedTools !== 0 ||
        (value.turn === 1
          ? process.toolActivityCount === 0
          : process.toolActivityCount !== 0)
      )
        reject("client-review-tool-use-invalid");
      const current = nativeObservations.slice(end, value.turnRange.end);
      if (value.turn === 1) {
        firstEvidence =
          current.some((item) => item.diffReadLinked) &&
          (profile === "text-tools" ||
            current.some(
              (item) =>
                item.imagePresent &&
                (client !== "claude" || item.imageReadLinked),
            ));
        if (
          !firstEvidence ||
          (profile === "text-tools" &&
            !current.some((item) => item.historyRetained))
        )
          reject("client-native-evidence-invalid");
      } else if (
        !firstEvidence ||
        current.some((item) => !item.historyRetained)
      )
        reject("client-review-history-invalid");
      sessionId = value.sessionId;
      end = value.turnRange.end;
      if (process.reportText === undefined)
        reject("client-output-format-invalid");
      priorReports.push(process.reportText);
      completedTurns++;
    },
  });
}

/** Use the existing controlled target with the concrete oracle, never a no-op callback. */
export function startReviewedControlledClientTarget(
  input: Omit<
    Parameters<typeof startControlledCompiledClientTarget>[0],
    | "fixtureDiffPath"
    | "fixtureDiffSha256"
    | "fixtureImagePath"
    | "fixtureImage"
  > & {
    fixtureDiffPath: string;
    fixtureDiffSha256: string;
    fixtureImagePath: string;
    fixtureImage: ImageFact;
  },
) {
  const nativeObservations: ReviewObservation[] = [];
  let oracle: ReturnType<typeof createClientReviewOracle> | undefined;
  return startControlledCompiledClientTarget({
    ...input,
    nativeObservations,
    createControl: (context) => {
      oracle = createClientReviewOracle({
        client: input.client,
        route: context.route,
        nativeObservations,
        profile: input.reviewProfile,
        fixture: {
          diffPath: input.fixtureDiffPath,
          diffSha256: input.fixtureDiffSha256,
          imagePath: input.fixtureImagePath,
          image: input.fixtureImage,
        },
      });
      return input.createControl({
        ...context,
        observeNativeRequest: oracle.observeNativeRequest,
        wrapNativeResponse: oracle.wrapNativeResponse,
      });
    },
    validateClientTurn: (value) => {
      if (oracle === undefined) throw new Error("client review oracle missing");
      return oracle.validateClientTurn(value);
    },
  });
}
