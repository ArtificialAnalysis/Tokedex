import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { SpendCall } from "@tokedex/llm-replay";
import { readCatalogue } from "../config/catalogue.ts";
import { startCompiledGatewayTarget } from "../targets/gateway-compiled.ts";
import { assertProofRuntimeCurrent } from "../targets/member-proof-authority.ts";
import {
  bindCapture,
  boundCaptureSpend,
  captureForwardGate,
  captureReservation,
  type CaptureBindingSelection,
  type CaptureSelection,
} from "./capture-native.ts";
import { validateSentParameters } from "./capture-parameters.ts";
import { LOCAL_PLACEHOLDER, PROVIDER_WIRES } from "./providers.ts";
import { startMockProxy } from "./server.ts";
import { SPEND_LEDGER_ENV, spendGuardFromEnvironment } from "./spend-guard.ts";
import { withCaptureLedgerLock } from "./capture-ledger-lock.ts";
import { captureBudgetCheck } from "./capture-accounting.ts";
import { loadRecordingCover } from "./propose-recording-cover.ts";
import { ONE_SHOT_MARKER } from "../config/markers.ts";
import { textFrom } from "../scenarios/bodies.ts";
import {
  captureApprovalLatch,
  captureSourceDigest,
  validateCaptureApproval,
} from "./capture-approval.ts";
import { gatewayDistIdentity } from "../targets/gateway-build.ts";
import { isRecord } from "../clients/types.ts";
import type { TargetOptions } from "../targets/types.ts";

export function validateCaptureAnswer(wire: string, value: unknown) {
  const answer = isRecord(value) ? value : {};
  const records = (value: unknown) =>
    Array.isArray(value) ? value.filter(isRecord) : [];
  const candidates = records(answer.candidates);
  const choices = records(answer.choices);
  const text =
    wire === "generate-content"
      ? candidates
          .flatMap((candidate) =>
            isRecord(candidate.content) ? records(candidate.content.parts) : [],
          )
          .filter((part) => part.thought !== true)
          .map((part) => (typeof part.text === "string" ? part.text : ""))
          .join("\n")
      : textFrom(wire, answer);
  const complete =
    wire === "generate-content"
      ? candidates.length > 0 &&
        candidates.every((candidate) => candidate.finishReason === "STOP")
      : wire === "messages"
        ? answer.stop_reason === "end_turn"
        : wire === "responses"
          ? answer.status === "completed"
          : wire === "chat-completions" &&
            choices.length > 0 &&
            choices.every((choice) => choice.finish_reason === "stop");
  if (!text.includes(ONE_SHOT_MARKER) || !complete)
    throw new Error(
      "capture one-shot marker missing or response incomplete; no fixtures generated",
    );
}

export async function sendNativeCapture(
  binding: ReturnType<typeof bindCapture>,
  proxyOrigin: string,
  captureObserver?: TargetOptions["captureObserver"],
) {
  const target = await startCompiledGatewayTarget({
    providerProxyOrigin: proxyOrigin,
    environment: {},
    captureObserver,
    memberProof: { expected: readCatalogue(), ...binding.memberProof },
  });
  try {
    const response = await fetch(`${target.baseUrl}${binding.path}`, {
      method: "POST",
      headers: {
        ...(binding.wire === "generate-content"
          ? { "x-goog-api-key": target.bearer }
          : { authorization: `Bearer ${target.bearer}` }),
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(binding.body),
      signal: AbortSignal.timeout(120_000),
    });
    await response.arrayBuffer();
    return response.status;
  } finally {
    await target.stop();
  }
}

/** Local HTTP only: the recorder refuses at reserve before connecting upstream. */
export async function previewNativeCapture(
  selection: CaptureBindingSelection,
  binding: ReturnType<typeof bindCapture>,
) {
  const descriptor = PROVIDER_WIRES.find(
    (entry) =>
      entry.provider === selection.witness.provider &&
      entry.wire === binding.wire,
  );
  if (!descriptor) throw new Error("no recorder for selected native wire");
  const gate = captureForwardGate(selection, binding.wire, undefined, true);
  let plannedCall: SpendCall | undefined;
  const preview = await startMockProxy({
    mode: "record",
    recordingPath: "/capture-planning-must-not-write/recordings.jsonl",
    credentials: { [descriptor.credential]: LOCAL_PLACEHOLDER },
    beforeForward: gate.check,
    spend: {
      async reserve(call) {
        if (plannedCall) return { refused: "capture-second-plan" };
        plannedCall = structuredClone(call);
        return { refused: "capture-planning-only" };
      },
    },
  });
  try {
    await sendNativeCapture(binding, preview.origin, gate.observe);
  } finally {
    await preview.close();
  }
  let exchange: ReturnType<typeof gate.result>;
  try {
    exchange = gate.result();
  } catch {
    throw new Error(
      `capture ${binding.wire} denied before planning: ${preview.takeRecordRefusals().join(", ") || "public contract or admission denial"}`,
    );
  }
  if (!plannedCall)
    throw new Error(
      "public capture request denied before provider reservation",
    );
  return { descriptor, exchange, plannedCall };
}

/** Capture has its own single-request runner, not a synthetic matrix cell. */
/**
 * `loadCover` supplies the shipped recording cover; a test that plans many
 * captures in one process derives it once (it takes seconds) instead of once
 * per capture. The command derives it fresh.
 */
export async function runCapture(
  args: string[],
  {
    loadCover = loadRecordingCover,
  }: { loadCover?: typeof loadRecordingCover } = {},
) {
  const index = args.indexOf("--capture-cover");
  const file = args[index + 1];
  if (
    args.some(
      (arg) =>
        arg === "--cells" ||
        arg === "--scope" ||
        arg.startsWith("--cells=") ||
        arg.startsWith("--scope="),
    )
  )
    throw new Error(
      "--capture-cover cannot be combined with --cells or --scope",
    );
  if (!file || file.startsWith("--"))
    throw new Error("--capture-cover requires a JSON file");
  const rest = [...args];
  rest.splice(index, 2);
  const dryRun = rest.includes("--dry-run");
  if (dryRun) rest.splice(rest.indexOf("--dry-run"), 1);
  const digestIndex = rest.indexOf("--expected-plan-sha256");
  const expectedDigest =
    digestIndex < 0 ? undefined : rest.splice(digestIndex, 2)[1];
  if (digestIndex >= 0 && !/^[a-f0-9]{64}$/u.test(expectedDigest ?? ""))
    throw new Error("--expected-plan-sha256 requires a reviewed plan digest");
  if (!dryRun && !expectedDigest)
    throw new Error(
      "live capture requires --expected-plan-sha256 from the reviewed dry-run",
    );
  const approvalIndex = rest.indexOf("--approval-file");
  const approvalFile =
    approvalIndex < 0 ? undefined : rest.splice(approvalIndex, 2)[1];
  const approvalHashIndex = rest.indexOf("--approval-sha256");
  const approvalHash =
    approvalHashIndex < 0 ? undefined : rest.splice(approvalHashIndex, 2)[1];
  if (
    (!dryRun || approvalFile || approvalHash) &&
    (!approvalFile || !/^[a-f0-9]{64}$/u.test(approvalHash ?? ""))
  )
    throw new Error(
      "live capture requires --approval-file and --approval-sha256 for the reviewed calls",
    );
  if (rest[0] === "--target" && rest[1] === "gateway-compiled")
    rest.splice(0, 2);
  if (rest.length)
    throw new Error(
      "capture supports only --target gateway-compiled and --dry-run",
    );
  const selection: CaptureSelection = JSON.parse(await readFile(file, "utf8"));
  const data = JSON.parse(
    await readFile(
      new URL("./recording-cover-data.json", import.meta.url),
      "utf8",
    ),
  );
  if (
    !selection ||
    !data.assignments.some(
      (entry: { witness: unknown; atoms: unknown[] }) =>
        isDeepStrictEqual(entry.witness, selection.witness) &&
        entry.atoms.some((atom) => isDeepStrictEqual(atom, selection.atom)),
    )
  )
    throw new Error(
      "capture must select an exact persisted cover atom and witness",
    );
  const catalogue = readCatalogue();
  const binding = bindCapture(catalogue.compiled, selection);
  captureBudgetCheck(selection.budget, selection.witness.provider, 0);
  const cover = await loadCover();
  if (
    cover.check(new Set(cover.required)).missing.length ||
    cover.check(new Set()).extras.length
  )
    throw new Error("persisted recording cover is stale or incomplete");
  await assertProofRuntimeCurrent(catalogue);
  const sourceDigest = await captureSourceDigest();
  const approvalRaw = approvalFile
    ? await readFile(approvalFile, "utf8")
    : undefined;
  const approvalContext = {
    sourceDigest,
    ledgerPath: selection.budget.attestation.currentLedgerReference,
    call: {
      provider: selection.witness.provider,
      wire: binding.wire,
      model: selection.witness.model,
      groupId: selection.groupId,
      deploymentId: selection.deploymentId,
    },
  };
  // Reject substituted floor sets before even the local planning reservation.
  if (approvalRaw !== undefined)
    validateCaptureApproval(approvalRaw, approvalHash!, approvalContext);
  const { descriptor, exchange, plannedCall } = await previewNativeCapture(
    selection,
    binding,
  );
  const reservation = captureReservation(selection, plannedCall);
  const plan = {
    groupId: binding.group.groupId,
    publicModelId: binding.group.publicModelId,
    deploymentId: binding.deployment.deploymentId,
    catalogueDigest: catalogue.compiled.contentDigest,
    sourceDigest: await captureSourceDigest(),
    gatewayDistDigest: await gatewayDistIdentity(),
    selectionSha256: createHash("sha256")
      .update(JSON.stringify(selection))
      .digest("hex"),
    witness: selection.witness,
    atom: selection.atom,
    nativeWire: binding.wire,
    providerHost: exchange.host,
    providerPath: exchange.path,
    plannedProviderForwards: 1,
    actualProviderForwards: 0,
    reservation,
    budget: selection.budget,
    accounting: captureBudgetCheck(
      selection.budget,
      selection.witness.provider,
      reservation.holdUsd,
    ),
    planningMode:
      "local HTTP native encoding; refused before external provider forward",
  };
  const planSha256 = createHash("sha256")
    .update(JSON.stringify(plan))
    .digest("hex");
  console.log(JSON.stringify({ ...plan, planSha256 }, null, 2));
  if (expectedDigest && expectedDigest !== planSha256)
    throw new Error("capture plan differs from reviewed digest");
  const approval =
    approvalRaw !== undefined
      ? validateCaptureApproval(approvalRaw, approvalHash!, {
          ...approvalContext,
          sourceDigest: plan.sourceDigest,
          call: { ...approvalContext.call, planSha256 },
        })
      : undefined;
  if (dryRun) return;
  if (!approval) throw new Error("live capture lacks a reviewed approval");

  const boundCall = plannedCall;
  const ledgerPath = process.env[SPEND_LEDGER_ENV] ?? "";
  if (
    !ledgerPath ||
    resolve(ledgerPath) !==
      resolve(selection.budget.attestation.currentLedgerReference)
  )
    throw new Error(
      "capture ledger differs from reviewed current-ledger reference",
    );
  await withCaptureLedgerLock(ledgerPath, async () => {
    const spend = spendGuardFromEnvironment();
    const claimApproval = await captureApprovalLatch(
      ledgerPath,
      approval.digest,
      approval.index,
      spend.ledger().calls.length,
      approval.approval.calls.length,
    );
    captureBudgetCheck(
      selection.budget,
      selection.witness.provider,
      reservation.holdUsd,
      spend.ledger(),
    );
    const credential = process.env[descriptor.credential];
    if (!credential)
      throw new Error(`capture requires ${descriptor.credential}`);
    const recordingPath = join(
      ".runs",
      "capture",
      new Date().toISOString().replaceAll(/[:.]/gu, "-"),
      "recordings.jsonl",
    );
    const liveGate = captureForwardGate(
      selection,
      binding.wire,
      exchange,
      true,
    );
    const proxy = await startMockProxy({
      mode: "record",
      credentials: { [descriptor.credential]: credential },
      recordingPath,
      beforeForward: liveGate.check,
      spend: boundCaptureSpend(boundCall, {
        async reserve(call) {
          if (Date.now() >= Date.parse(approval.approval.expiresAt))
            return { refused: "capture-approval-expired" };
          try {
            captureBudgetCheck(
              selection.budget,
              call.provider,
              reservation.holdUsd,
              spend.ledger(),
            );
          } catch {
            return { refused: "capture-accounting-stop" };
          }
          await claimApproval();
          return spend.reserve(call);
        },
      }),
    });
    let status: number;
    try {
      status = await sendNativeCapture(binding, proxy.origin, liveGate.observe);
    } finally {
      await proxy.drain();
      await proxy.close();
    }
    liveGate.result();
    if (status < 200 || status >= 300)
      throw new Error(
        `capture public request failed (${status}); no fixtures generated`,
      );
    const rows = (await readFile(recordingPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    if (
      rows.length !== 1 ||
      rows[0].provider !== selection.witness.provider ||
      rows[0].wire !== binding.wire ||
      rows[0].request_model !== selection.witness.model ||
      !isDeepStrictEqual(rows[0].sent_request_body, reservation.body)
    )
      throw new Error(
        "capture requires exactly one recording of the bound provider body",
      );
    validateCaptureAnswer(binding.wire, rows[0].response_body);
    rows[0].request_parameters = validateSentParameters(
      binding.wire,
      rows[0].sent_request_body,
      selection.atom[3],
    );
    await writeFile(recordingPath, JSON.stringify(rows[0]) + "\n");
    console.log(
      `validated capture kept at ${recordingPath}; no fixtures generated`,
    );
  });
}
