import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import assert from "node:assert/strict";
import { test } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureApprovalLatch,
  captureExecutionDigest,
  captureSourceDigest,
  validateCaptureApproval,
  type CaptureApproval,
} from "../mock/capture-approval.ts";
import { readCatalogue } from "../config/catalogue.ts";
import { COMPILED_NATIVE_WIRES } from "../mock/providers.ts";
import { runCapture } from "../mock/run-capture.ts";
import { loadRecordingCover } from "../mock/propose-recording-cover.ts";
import type { CaptureSelection } from "../mock/capture-native.ts";

const hash = (raw: string) => createHash("sha256").update(raw).digest("hex");
const bindingsRaw = readFileSync(
  new URL("../mock/capture-floor-bindings.json", import.meta.url),
  "utf8",
);
const bindings = JSON.parse(bindingsRaw) as {
  groupId: string;
  deploymentId: string;
}[];

function callFor(binding: (typeof bindings)[number], index: number) {
  const compiled = readCatalogue().compiled;
  const group = compiled.deploymentGroups.find(
    (entry) => entry.groupId === binding.groupId,
  )!;
  const member = compiled.deployments.find(
    (entry) => entry.deploymentId === binding.deploymentId,
  )!;
  return {
    ...binding,
    provider: member.providerId,
    wire: COMPILED_NATIVE_WIRES[singleWireOperation(group).providerDialectId],
    model: member.upstreamModelId,
    planSha256: index.toString(16).padStart(64, "0"),
  };
}

function nonFloorCalls() {
  const compiled = readCatalogue().compiled;
  const tuples = new Set<string>();
  return compiled.deploymentGroups
    .filter(
      (group) =>
        group.enabled &&
        group.discovery.listed &&
        group.operations.every(
          (slice) => slice.providerDialectId === group.clientDialectId,
        ) &&
        COMPILED_NATIVE_WIRES[group.clientDialectId] &&
        !bindings.some((binding) => binding.groupId === group.groupId),
    )
    .map((group) =>
      callFor(
        { groupId: group.groupId, deploymentId: group.deploymentIds[0] },
        9,
      ),
    )
    .filter((call) => {
      const tuple = JSON.stringify([call.provider, call.wire, call.model]);
      if (tuples.has(tuple)) return false;
      tuples.add(tuple);
      return true;
    })
    .slice(0, 5);
}

test("approval execution identity detects post-reservation code drift despite an unchanged native plan", async () => {
  const root = await mkdtemp(join(tmpdir(), "capture-execution-"));
  try {
    const file = join(root, "proxy.js");
    await writeFile(file, "export const forward = 'reserve-then-send';\n");
    const roots = [{ label: "synthetic-executed-runtime", path: root }];
    const sourceDigest = await captureExecutionDigest(roots);
    assert.equal(await captureExecutionDigest(roots), sourceDigest);
    const { approval, context, now } = synthetic();
    approval.sourceDigest = sourceDigest;
    context.sourceDigest = sourceDigest;
    const raw = JSON.stringify(approval);
    validateCaptureApproval(raw, hash(raw), context, now);
    await writeFile(file, "export const forward = 'send-without-reserve';\n");
    context.sourceDigest = await captureExecutionDigest(roots);
    assert.notEqual(context.sourceDigest, sourceDigest);
    assert.throws(
      () => validateCaptureApproval(raw, hash(raw), context, now),
      /source/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function synthetic() {
  const approval: CaptureApproval = {
    schema: "aa-router.capture-approval/v1",
    reference: "synthetic-only-not-an-operator-approval",
    operator: "synthetic-reviewer",
    sourceDigest: "a".repeat(64),
    bindingsSha256: hash(bindingsRaw),
    notBefore: "2020-01-01T00:00:00Z",
    expiresAt: "2020-01-02T00:00:00Z",
    ledgerPath: "/synthetic-ledger",
    runStopUsd: 1,
    calls: bindings.map(callFor),
  };
  const context = {
    sourceDigest: approval.sourceDigest,
    ledgerPath: approval.ledgerPath,
    call: approval.calls[0],
  };
  const now = Date.parse("2020-01-01T12:00:00Z");
  return { approval, context, now };
}

test("approval binds a subset of the floor bindings, source, operator, expiry, ledger and selected plan", () => {
  const { approval, context, now } = synthetic();
  const raw = JSON.stringify(approval);
  assert.equal(validateCaptureApproval(raw, hash(raw), context, now).index, 0);
  for (const [index, call] of approval.calls.entries())
    assert.equal(
      validateCaptureApproval(raw, hash(raw), { ...context, call }, now).index,
      index,
    );
  const reordered = JSON.stringify({
    ...approval,
    calls: [...approval.calls].reverse(),
  });
  assert.equal(
    validateCaptureApproval(reordered, hash(reordered), context, now).index,
    approval.calls.length - 1,
  );
  for (const calls of [approval.calls.slice(0, 6), approval.calls.slice(-2)]) {
    const subset = JSON.stringify({ ...approval, calls });
    for (const [index, call] of calls.entries())
      assert.equal(
        validateCaptureApproval(subset, hash(subset), { ...context, call }, now)
          .index,
        index,
      );
  }
  for (const [calls, expected] of [
    [[], /call set is invalid/],
    [
      [approval.calls[0], approval.calls[0]],
      /distinct maintained floor bindings/,
    ],
    [
      [approval.calls[0], nonFloorCalls()[0]],
      /distinct maintained floor bindings/,
    ],
  ] as const) {
    const raw = JSON.stringify({ ...approval, calls });
    assert.throws(
      () => validateCaptureApproval(raw, hash(raw), context, now),
      expected,
    );
  }
  assert.throws(
    () => validateCaptureApproval(raw, "f".repeat(64), context, now),
    /checksum/,
  );
  for (const mutate of [
    (input: CaptureApproval) => {
      input.calls.push({ ...input.calls[0], model: "extra" });
    },
    (input: CaptureApproval) => {
      input.calls[1] = { ...input.calls[0] };
    },
    (input: CaptureApproval) => {
      input.calls[0].model = "substitution";
    },
    (input: CaptureApproval) => {
      input.calls[0].groupId = "changed-binding";
    },
    (input: CaptureApproval) => {
      input.calls[0].planSha256 = "f".repeat(64);
    },
    (input: CaptureApproval) => {
      input.sourceDigest = "f".repeat(64);
    },
    (input: CaptureApproval) => {
      input.operator = "";
    },
    (input: CaptureApproval) => {
      input.expiresAt = "2019-01-01T00:00:00Z";
    },
    (input: CaptureApproval) => {
      input.notBefore = "2021-01-01T00:00:00Z";
    },
    (input: CaptureApproval) => {
      input.ledgerPath = "/other-ledger";
    },
  ]) {
    const changed = structuredClone(approval);
    mutate(changed);
    const raw = JSON.stringify(changed);
    assert.throws(() => validateCaptureApproval(raw, hash(raw), context, now));
  }
});

test("floor approval rejects distinct non-floor substitutions, selection escape and content hash drift", () => {
  const { approval, context, now } = synthetic();
  const substitutes = nonFloorCalls();
  assert.equal(substitutes.length, 5);
  for (const field of ["provider", "wire", "model"] as const) {
    const changed = structuredClone(approval);
    // Change an unselected call: membership of the selected plan still matches.
    changed.calls[5][field] = field === "wire" ? "messages" : "substitute";
    const raw = JSON.stringify(changed);
    assert.throws(
      () => validateCaptureApproval(raw, hash(raw), context, now),
      /compiled provider\/wire\/model authority/,
    );
  }
  for (const calls of [
    [...approval.calls.slice(0, 5), substitutes[0]],
    [approval.calls[0], ...substitutes],
  ]) {
    assert.equal(
      new Set(
        calls.map((call) =>
          JSON.stringify([call.provider, call.wire, call.model]),
        ),
      ).size,
      6,
    );
    const raw = JSON.stringify({ ...approval, calls });
    assert.throws(
      () => validateCaptureApproval(raw, hash(raw), context, now),
      /distinct maintained floor bindings/,
    );
  }
  const raw = JSON.stringify(approval);
  assert.throws(
    () =>
      validateCaptureApproval(
        raw,
        hash(raw),
        { ...context, call: substitutes[0] },
        now,
      ),
    /not in the reviewed approval/,
  );
  const drift = JSON.stringify({
    ...approval,
    // Identical parsed bindings are insufficient: approval pins the file bytes.
    bindingsSha256: hash(JSON.stringify(bindings)),
  });
  assert.throws(
    () => validateCaptureApproval(drift, hash(drift), context, now),
    /floor bindings content checksum mismatch/,
  );
});

// Each refusal first derives the shipped recording cover in the capture
// command, which can outlast the shared case timeout on a loaded machine.
test("maintained capture refuses substituted floor sets and hash drift before planning reservations, forwards or credentials", async () => {
  const root = await mkdtemp(join(tmpdir(), "floor-refusal-"));
  const previousEnv = process.env;
  const previousFetch = globalThis.fetch;
  let credentialReads = 0;
  let requests = 0;
  try {
    const { approval } = synthetic();
    approval.sourceDigest = await captureSourceDigest();
    approval.notBefore = "2020-01-01T00:00:00Z";
    approval.expiresAt = "2100-01-01T00:00:00Z";
    approval.ledgerPath = join(root, "ledger.json");
    const call = approval.calls[0];
    const compiled = readCatalogue().compiled;
    const group = compiled.deploymentGroups.find(
      (entry) => entry.groupId === call.groupId,
    )!;
    const data = JSON.parse(
      readFileSync(
        new URL("../mock/recording-cover-data.json", import.meta.url),
        "utf8",
      ),
    );
    const assignment = data.assignments.find(
      (entry: { witness: CaptureSelection["witness"] }) =>
        entry.witness.provider === call.provider &&
        entry.witness.model === call.model &&
        entry.witness.dialect === group.clientDialectId,
    );
    const selection: CaptureSelection = {
      groupId: call.groupId,
      deploymentId: call.deploymentId,
      witness: assignment.witness,
      atom: assignment.atoms.find(
        (atom: unknown[]) => atom[2] === "basic-response",
      ),
      budget: {
        stopUsd: 1,
        providerStopsUsd: { [call.provider]: 0.9 },
        attestation: {
          reference: "synthetic-only",
          coverage: "disposable synthetic ledger only",
          currentLedgerReference: approval.ledgerPath,
          ledgerUsdByProvider: { [call.provider]: 0 },
          outsideLedger: [],
        },
      },
    };
    const selectionFile = join(root, "selection.json");
    const approvalFile = join(root, "approval.json");
    await writeFile(selectionFile, JSON.stringify(selection));
    process.env = new Proxy({} as NodeJS.ProcessEnv, {
      get(_target, key) {
        if (
          typeof key === "string" &&
          /API_KEY|SPEND_LEDGER|SPEND_STOP/u.test(key)
        ) {
          credentialReads++;
          throw new Error(`forbidden environment read ${key}`);
        }
        return undefined;
      },
    });
    globalThis.fetch = async () => {
      requests++;
      throw new Error(
        "refusal must precede even local planning HTTP/reservation",
      );
    };
    const substitutes = nonFloorCalls();
    // Each refusal checks the same shipped recording cover; derive it once.
    let cover: ReturnType<typeof loadRecordingCover> | undefined;
    const loadCover = () => (cover ??= loadRecordingCover());
    for (const [changed, expected] of [
      [
        { ...approval, calls: [...approval.calls.slice(0, 5), substitutes[0]] },
        /distinct maintained floor bindings/,
      ],
      [
        { ...approval, calls: [call, ...substitutes] },
        /distinct maintained floor bindings/,
      ],
      [
        { ...approval, bindingsSha256: hash(JSON.stringify(bindings)) },
        /floor bindings content checksum mismatch/,
      ],
    ] as const) {
      const raw = JSON.stringify(changed);
      await writeFile(approvalFile, raw);
      await assert.rejects(
        runCapture(
          [
            "--capture-cover",
            selectionFile,
            "--expected-plan-sha256",
            call.planSha256,
            "--approval-file",
            approvalFile,
            "--approval-sha256",
            hash(raw),
          ],
          { loadCover },
        ),
        expected,
      );
    }
    assert.equal(requests, 0);
    assert.equal(credentialReads, 0);
    assert.deepEqual((await readdir(root)).sort(), [
      "approval.json",
      "selection.json",
    ]);
  } finally {
    process.env = previousEnv;
    globalThis.fetch = previousFetch;
    await rm(root, { recursive: true, force: true });
  }
});

test("approval consumption survives command restart and rejects replay, changed approvals and orphan ledgers", async () => {
  const root = await mkdtemp(join(tmpdir(), "capture-approval-"));
  const ledger = join(root, "ledger.json");
  try {
    const claim = await captureApprovalLatch(ledger, "a".repeat(64), 0, 0, 6);
    await claim();
    await assert.rejects(claim, /already claimed/);
    await assert.rejects(
      captureApprovalLatch(ledger, "a".repeat(64), 0, 1, 6),
      /consumed/,
    );
    await assert.rejects(
      captureApprovalLatch(ledger, "b".repeat(64), 1, 1, 6),
      /changed/,
    );
    await assert.rejects(
      captureApprovalLatch(ledger, "a".repeat(64), 1, 0, 6),
      /invalid consumption state/,
    );
    await (
      await captureApprovalLatch(ledger, "a".repeat(64), 1, 1, 6)
    )();
    const fresh = join(root, "fresh.json");
    await assert.rejects(
      captureApprovalLatch(fresh, "a".repeat(64), 2, 0, 2),
      /invalid consumption state/,
    );
    await (
      await captureApprovalLatch(fresh, "a".repeat(64), 1, 0, 2)
    )();
    await assert.rejects(
      captureApprovalLatch(join(root, "orphan.json"), "a".repeat(64), 0, 1, 6),
      /no approval consumption/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
