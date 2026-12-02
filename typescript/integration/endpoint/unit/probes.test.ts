import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "vitest";

import { captureRequest, STORED_BODY_CHARACTERS } from "../run/probes.ts";

test("a probe parses the whole body and stores only its first characters", async () => {
  const data = Array.from({ length: 2_000 }, (_, index) => ({
    id: `aa/model-${String(index)}`,
    object: "model",
  }));
  const body = JSON.stringify({ object: "list", data });
  assert.ok(body.length > STORED_BODY_CHARACTERS);
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const probe = await captureRequest(`http://127.0.0.1:${String(port)}/`);
    assert.deepEqual(probe.payload, { object: "list", data });
    assert.equal(probe.responseText, body.slice(0, STORED_BODY_CHARACTERS));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
