// The built Docker image's runner and readiness lifecycle: late runner output,
// probe cancellation, suite image aliases, and a gateway that starts slowly or
// exits while starting. The relay, call binding and extracted launcher cases are
// in built-docker-image.relay.gateway-artifact.ts; the other built Docker image
// cases are in the sibling built-docker-image.*.gateway-artifact.ts files.
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import {
  buildDockerSuiteImageV2,
  docker,
  dockerMatrixResources,
  removeDockerSuiteImageV2,
  tagDockerSuiteImageV2,
  withActualDockerRelayReadinessV2,
} from "./built-docker-image-artifact.js";
import { postSdkResourceIdV2, waitForDockerGatewayV2, runDockerCommandV2 } from "./built-docker-gateway-v2.js";
import { createFinalEvidenceV2 } from "./run-controller-v2.js";

beforeAll(buildDockerSuiteImageV2);
afterAll(removeDockerSuiteImageV2);

test("the Docker runner keeps output that reaches stdout after the CLI process has exited", async () => {
  const bin = await mkdtemp(join(tmpdir(), "post-sdk-fake-docker-"));
  const path = process.env.PATH;
  try {
    await writeFile(join(bin, "docker"), "#!/bin/sh\n(sleep 0.3; printf 'late output') &\nexit 0\n");
    await chmod(join(bin, "docker"), 0o755);
    process.env.PATH = `${bin}:${path ?? ""}`;
    assert.equal(await docker(["exec", "fixture", "true"]), "late output");
  } finally {
    process.env.PATH = path;
    await rm(bin, { recursive: true, force: true });
  }
});

test("Docker gateway readiness probe receives and rejects controller cancellation", async () => {
  const abort = new AbortController();
  let observed: AbortSignal | undefined;
  const blockingDocker: typeof docker = async (_args, _input, signal) =>
    new Promise<string>((_resolve, reject) => {
      observed = signal;
      signal?.addEventListener(
        "abort",
        () => reject(new Error("docker probe cancelled")),
        { once: true },
      );
    });
  const waiting = waitForDockerGatewayV2({
    container: "post-sdk-cancelled-probe",
    signal: abort.signal,
    dockerCommand: blockingDocker,
  });
  abort.abort();
  await assert.rejects(waiting, /cancelled/u);
  assert.equal(observed?.aborted, true);
});

test("Docker host image aliases retain the suite image after case cleanup", async () => {
  const resources = dockerMatrixResources;
  assert.ok(resources);
  const tag = `tokedex-post-sdk-alias:${postSdkResourceIdV2()}`;
  const imageId = () => runDockerCommandV2(["image", "inspect", "--format", "{{.Id}}", resources.tag]);
  const original = await imageId();
  try {
    await tagDockerSuiteImageV2(tag);
    assert.equal(await runDockerCommandV2(["image", "inspect", "--format", "{{.Id}}", tag]), original);
  } finally {
    await runDockerCommandV2(["image", "rm", "--force", tag]);
  }
  assert.equal(await imageId(), original);
});

test("built Docker gateway that starts slower than a fixed readiness wait still serves its one native dispatch", async () => {
  await withActualDockerRelayReadinessV2({ gateway: { startDelayMs: 20_000 } }, async ({ controller, caseId, nativeCalls }) => {
    assert.equal(await controller.run({ caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal }), "passed");
    controller.finalize();
    const evidence = createFinalEvidenceV2(controller);
    assert.deepEqual([nativeCalls(), evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1, 1]);
  });
});

test("built Docker gateway that exits while starting fails readiness at once, before any native dispatch", async () => {
  await withActualDockerRelayReadinessV2({ gateway: { startDelayMs: 1_000, exitDuringStart: true } }, async ({ controller, caseId, nativeCalls }) => {
    await assert.rejects(controller.run({ caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal }), /executor-rejected-before-transport/u);
    controller.finalize();
    const evidence = createFinalEvidenceV2(controller);
    assert.deepEqual([nativeCalls(), evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [0, 1, 0, 0]);
  });
});
