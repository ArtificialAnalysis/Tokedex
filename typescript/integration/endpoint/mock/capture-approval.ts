import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readCatalogue } from "../config/catalogue.ts";
import { COMPILED_NATIVE_WIRES } from "./providers.ts";

type ApprovedCall = {
  provider: string;
  wire: string;
  model: string;
  groupId: string;
  deploymentId: string;
  planSha256: string;
};
export type CaptureApproval = {
  schema: "aa-router.capture-approval/v1";
  reference: string;
  operator: string;
  sourceDigest: string;
  bindingsSha256: string;
  notBefore: string;
  expiresAt: string;
  ledgerPath: string;
  runStopUsd: number;
  calls: ApprovedCall[];
};
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const hash = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

/** Approval is reviewed data, never synthesized from whatever the CLI selected. */
export function validateCaptureApproval(
  raw: string,
  expectedDigest: string,
  context: {
    sourceDigest: string;
    ledgerPath: string;
    // Before local encoding, validate membership without the not-yet-known plan.
    call: Omit<ApprovedCall, "planSha256"> & { planSha256?: string };
  },
  now = Date.now(),
) {
  if (!hash(expectedDigest) || digest(raw) !== expectedDigest)
    throw new Error("capture approval file checksum mismatch");
  const approval = JSON.parse(raw) as CaptureApproval;
  if (
    approval.schema !== "aa-router.capture-approval/v1" ||
    typeof approval.reference !== "string" ||
    !approval.reference.trim() ||
    typeof approval.operator !== "string" ||
    !approval.operator.trim() ||
    !hash(approval.sourceDigest) ||
    approval.sourceDigest !== context.sourceDigest ||
    approval.runStopUsd !== 1 ||
    typeof approval.ledgerPath !== "string" ||
    resolve(approval.ledgerPath) !== resolve(context.ledgerPath) ||
    !Number.isFinite(Date.parse(approval.notBefore)) ||
    !Number.isFinite(Date.parse(approval.expiresAt)) ||
    now < Date.parse(approval.notBefore) ||
    now >= Date.parse(approval.expiresAt) ||
    !Array.isArray(approval.calls) ||
    approval.calls.length === 0
  )
    throw new Error(
      "capture approval metadata, source, expiry, ledger or call set is invalid",
    );
  const bindingsRaw = readFileSync(
    new URL("./capture-floor-bindings.json", import.meta.url),
    "utf8",
  );
  if (approval.bindingsSha256 !== digest(bindingsRaw))
    throw new Error(
      "capture approval floor bindings content checksum mismatch",
    );
  const bindings = JSON.parse(bindingsRaw) as {
    groupId: string;
    deploymentId: string;
  }[];
  const identity = (binding: { groupId: string; deploymentId: string }) =>
    JSON.stringify([binding.groupId, binding.deploymentId]);
  const remaining = new Set(bindings.map(identity));
  if (bindings.length === 0 || remaining.size !== bindings.length)
    throw new Error(
      "maintained capture floor bindings must be non-empty and unique",
    );
  const compiled = readCatalogue().compiled;
  const tuples = new Set<string>();
  for (const call of approval.calls) {
    if (
      ![
        call.provider,
        call.wire,
        call.model,
        call.groupId,
        call.deploymentId,
      ].every((value) => typeof value === "string" && value.length > 0) ||
      ![
        "messages",
        "generate-content",
        "chat-completions",
        "responses",
      ].includes(call.wire) ||
      !hash(call.planSha256)
    )
      throw new Error("capture approval has an invalid exact call binding");
    const group = compiled.deploymentGroups.find(
      (entry) => entry.groupId === call.groupId,
    );
    const deployment = compiled.deployments.find(
      (entry) => entry.deploymentId === call.deploymentId,
    );
    if (
      !remaining.delete(identity(call)) ||
      !group ||
      !deployment ||
      !group.deploymentIds.includes(call.deploymentId) ||
      call.provider !== deployment.providerId ||
      call.model !== deployment.upstreamModelId ||
      call.wire !==
        COMPILED_NATIVE_WIRES[singleWireOperation(group).providerDialectId]
    )
      throw new Error(
        "capture approval calls must be distinct maintained floor bindings with compiled provider/wire/model authority",
      );
    const tuple = JSON.stringify([call.provider, call.wire, call.model]);
    if (tuples.has(tuple))
      throw new Error(
        "capture approval duplicates a provider/wire/model tuple",
      );
    tuples.add(tuple);
  }
  const index = approval.calls.findIndex((call) =>
    Object.entries(context.call).every(
      ([key, value]) => call[key as keyof ApprovedCall] === value,
    ),
  );
  if (index < 0)
    throw new Error("capture call or plan is not in the reviewed approval");
  return { approval, index, digest: expectedDigest };
}

/** Call only while holding the exclusive capture-ledger lock. Claims survive
 * crashes and refusals: a possibly sent call is never released for replay.
 */
export async function captureApprovalLatch(
  ledgerPath: string,
  approvalDigest: string,
  index: number,
  ledgerCalls: number,
  approvedCalls: number,
) {
  const path = `${ledgerPath}.capture-approval.json`;
  let state: { schema: string; approvalDigest: string; claimed: number[] };
  try {
    state = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (ledgerCalls !== 0)
      throw new Error(
        "capture ledger has calls but no approval consumption state",
      );
    state = {
      schema: "aa-router.capture-consumption/v1",
      approvalDigest,
      claimed: [],
    };
  }
  if (
    state.schema !== "aa-router.capture-consumption/v1" ||
    state.approvalDigest !== approvalDigest ||
    !Array.isArray(state.claimed) ||
    state.claimed.length !== ledgerCalls ||
    state.claimed.some(
      (entry) =>
        !Number.isInteger(entry) || entry < 0 || entry >= approvedCalls,
    ) ||
    new Set(state.claimed).size !== state.claimed.length ||
    state.claimed.includes(index) ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= approvedCalls
  )
    throw new Error(
      "capture approval changed, was consumed, or has invalid consumption state",
    );
  let used = false;
  return async () => {
    if (used) throw new Error("capture approval already claimed");
    used = true;
    state.claimed.push(index);
    await writeFile(`${path}.tmp`, JSON.stringify(state) + "\n", {
      mode: 0o600,
    });
    await rename(`${path}.tmp`, path);
  };
}

/** Hash executed files, not package versions or source-only build inputs. */
export async function captureExecutionDigest(
  roots: readonly { label: string; path: string }[],
) {
  const hash = createHash("sha256");
  async function visit(path: string, label: string) {
    const entries = await readdir(path, { withFileTypes: true });
    for (const entry of entries.sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      const child = join(path, entry.name);
      const identity = `${label}/${entry.name}`;
      if (entry.isDirectory()) await visit(child, identity);
      else if (
        /\.(?:js|mjs|ts)$/u.test(entry.name) &&
        !entry.name.endsWith(".d.ts")
      ) {
        const bytes = await readFile(child);
        hash
          .update(identity)
          .update("\0")
          .update(String(bytes.length))
          .update("\0")
          .update(bytes);
      }
    }
  }
  for (const root of roots) await visit(root.path, root.label);
  return hash.digest("hex");
}

export async function captureSourceDigest() {
  const files = [
    "capture-approval.ts",
    "capture-floor-bindings.json",
    "capture-native.ts",
    "capture-accounting.ts",
    "capture-ledger-lock.ts",
    "capture-parameters.ts",
    "run-capture.ts",
    "run-mockgen.ts",
    "spend-guard.ts",
    "server.ts",
    "record-selection.ts",
    "record-scope-approval.ts",
    "run-record-scope.ts",
    "run-shared.ts",
    "../register-suite.ts",
    "classify.ts",
    "template.ts",
    "../report/evidence-store.ts",
  ];
  const hash = createHash("sha256");
  for (const file of files)
    hash
      .update(file)
      .update("\0")
      .update(await readFile(new URL(file, import.meta.url)));
  hash.update(
    await captureExecutionDigest([
      {
        label: "llm-replay/dist",
        path: dirname(
          fileURLToPath(import.meta.resolve("@tokedex/llm-replay")),
        ),
      },
      {
        label: "targets",
        path: fileURLToPath(new URL("../targets/", import.meta.url)),
      },
      ...[
        "config",
        "run",
        "scenarios",
        "clients",
        "mock",
        "matrix",
        "report",
      ].map((label) => ({
        label,
        path: fileURLToPath(new URL(`../${label}/`, import.meta.url)),
      })),
      ...["@tokedex/engine", "@tokedex/core"].map((name) => ({
        label: name,
        path: dirname(fileURLToPath(import.meta.resolve(name))),
      })),
      ...[
        "codecs",
        "provider-runtime-assets",
        "provider-configuration",
        "providers/openai",
        "providers/anthropic",
        "providers/google",
        "providers/openai-compatible",
      ].map((name) => ({
        label: `built/${name}`,
        path: fileURLToPath(
          new URL(`../../../packages/${name}/dist/`, import.meta.url),
        ),
      })),
    ]),
  );
  return hash.digest("hex");
}
