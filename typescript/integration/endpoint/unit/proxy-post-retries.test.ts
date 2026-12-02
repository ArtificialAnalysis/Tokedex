import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { withPassCounts } from "../mock/run-shared.ts";
import {
  proxyPostRetryLine,
  runStamp,
  stampRunKind,
} from "../report/run-kind.ts";
const NONE = { proxy_post_retries: 0, client_exit_hangs: 0 };

test("a pass's retries join its stamped diagnostics and the comparator line", async () => {
  assert.equal(withPassCounts(undefined, NONE), undefined);
  const restarts = {
    target_restarts: [{ classification: "workerd-socket-loss" }],
  };
  assert.equal(withPassCounts(restarts, NONE), restarts);
  const diagnostics = withPassCounts(restarts, {
    ...NONE,
    proxy_post_retries: 2,
  });
  assert.deepEqual(diagnostics, { ...restarts, proxy_post_retries: 2 });

  const root = await mkdtemp(join(tmpdir(), "proxy-post-retries-"));
  try {
    await stampRunKind(root, "mocked", undefined, "worker", diagnostics);
    const stamp = await runStamp(root);
    assert.equal(stamp?.diagnostics?.proxy_post_retries, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  assert.equal(
    proxyPostRetryLine("worker", 2),
    'worker: dev proxy POST retries 2 (diagnostic; wrangler-proxy-post-retry after a fetch rejected with "Network connection lost."; each first attempt may already have run)',
  );
});
