import assert from "node:assert/strict";
import { test } from "vitest";

import { startMockProxy } from "../mock/server.ts";
import {
  ENCRYPTED_REASONING_INCLUDE_MODEL,
  assertEncryptedReasoningInclude,
  encryptedReasoningIncludeBody,
  encryptedReasoningIncludeReply,
} from "../scenarios/encrypted-reasoning-include.ts";
import { startTarget } from "../targets/index.ts";

test("installed compiled Chat route accepts a synthetic Codex-shaped encrypted include with disclosure", async () => {
  let exchanges = 0;
  const proxy = await startMockProxy({
    mode: "replay",
    fixtures: {},
    intercept: (request) => {
      exchanges += 1;
      return encryptedReasoningIncludeReply(request);
    },
  });
  try {
    const target = await startTarget("gateway", {
      commitSha: "c".repeat(40),
      providerProxyOrigin: proxy.origin,
    });
    try {
      for (const fidelity of ["strict", "best_effort"]) {
        const response = await fetch(`${target.baseUrl}/v1/responses`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${target.bearer}`,
            "content-type": "application/json",
            "x-tokedex-fidelity-policy": fidelity,
          },
          body: JSON.stringify(
            encryptedReasoningIncludeBody(ENCRYPTED_REASONING_INCLUDE_MODEL),
          ),
        });
        const responseText = await response.text();
        const assertions = assertEncryptedReasoningInclude({
          status: response.status,
          headers: Object.fromEntries(response.headers),
          responseText,
          payload: JSON.parse(responseText),
        });
        assert.equal(assertions.mock_transport_only, true);
        assert.equal(assertions.provider_qualification, false);
        assert.equal(target.providerMode, "proxy");
        assert.ok(response.headers.get("x-tokedex-deployment"));
      }
      assert.equal(exchanges, 2);
      assert.deepEqual(proxy.takeFallbackServes(), []);
    } finally {
      await target.stop();
    }
  } finally {
    await proxy.close();
  }
});
