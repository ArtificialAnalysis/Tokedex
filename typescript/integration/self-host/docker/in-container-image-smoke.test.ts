import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "vitest";
import { main, type ImageSmokeInput } from "../../../../docker/in-container/image-smoke.js";
import { runImageSmoke } from "../../../../docker/verify-compiled-gateway-image.js";

const cases = Object.fromEntries(
  [
    "openai.chat-completions",
    "openai.responses",
    "anthropic.messages",
    "google.generate-content",
  ].map((protocol) => [
    protocol,
    {
      publicModelId: `public-${protocol}`,
      upstreamModelId: "native",
      url: "https://provider.invalid",
    },
  ]),
);

for (const failure of [
  "none",
  "empty-models",
  "authority",
  "stream",
  "response-id",
  "http",
  "restart",
  "mint-refused",
  "mint-tokenless",
] as const) {
  test(`typed image smoke ${failure === "none" || failure === "restart" ? "passes" : "refuses"} ${failure}`, async () => {
    const requests: { path: string; body: Record<string, unknown> }[] = [];
    const server = createServer((request, response) => void (async () => {
      let text = "";
      for await (const chunk of request) text += String(chunk);
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      const path = request.url ?? "";
      requests.push({ path, body });
      // The master key opens only the control plane; `/v1` gets the minted key.
      assert.equal(
        request.headers[
          path.includes(":generateContent") ? "x-goog-api-key" : "authorization"
        ],
        path.startsWith("/control/")
          ? "Bearer fixture-master-key"
          : path.includes(":generateContent")
            ? "tokedex_ik_fixture"
            : "Bearer tokedex_ik_fixture",
      );
      const reply = (value: unknown) => {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(value));
      };
      if (path === "/control/v1/inference-keys") {
        response.statusCode = failure === "mint-refused" ? 403 : 201;
        return reply(
          failure === "mint-refused"
            ? { error: { code: "forbidden" } }
            : failure === "mint-tokenless"
              ? { object: "inference_key" }
              : { object: "inference_key", token: "tokedex_ik_fixture" },
        );
      }
      if (path === "/v1/models")
        return reply({
          object: "list",
          data: failure === "empty-models" ? [] : [{ id: "model" }],
        });
      if (path === "/control/v1/catalogue/groups")
        return reply({
          data: [
            {
              configurationContentDigest:
                failure === "authority" ? "wrong" : "fixture-digest",
            },
          ],
        });
      if (body.stream) {
        response.setHeader("content-type", "text/event-stream");
        response.end(
          failure === "stream" ? "data: unfinished\n\n" : "data: [DONE]\n\n",
        );
        return;
      }
      if (failure === "http") {
        response.statusCode = 500;
        return reply({ error: "fixture refusal" });
      }
      return reply(
        path === "/v1/responses" && failure === "response-id"
          ? {}
          : { id: "response-fixture" },
      );
    })());
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const input: ImageSmokeInput = {
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      masterKey: "fixture-master-key",
      cases,
      configurationContentDigest: "fixture-digest",
      ...(failure === "restart" ? { restart: true } : {}),
    };
    try {
      if (failure === "none" || failure === "restart") {
        await main(input);
        if (failure === "restart") assert.equal(requests.length, 2);
        else {
          assert.equal(requests.length, 9);
          assert.ok(
            requests.some(
              (request) =>
                request.body.previous_response_id === "response-fixture",
            ),
          );
          assert.ok(
            requests.some((request) =>
              request.path.includes(":generateContent"),
            ),
          );
        }
      } else {
        const reason = {
          "mint-refused": /minting an inference key returned 403: .*forbidden/u,
          "mint-tokenless": /minting an inference key returned no token/u,
        }[failure as string];
        if (reason === undefined) await assert.rejects(main(input));
        else await assert.rejects(main(input), reason);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
}

test("image smoke keeps the master key and authorization headers out of docker exec argv", async () => {
  const calls: { args: readonly string[]; source: string | undefined }[] = [];
  await runImageSmoke({
    container: "fixture-container",
    smoke: {
      baseUrl: "http://127.0.0.1:4000",
      masterKey: "fixture-master-key",
      cases,
      configurationContentDigest: "fixture-digest",
    },
    dockerCommand: async (args, source) => {
      calls.push({ args, source });
      return "";
    },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.args, [
    "exec",
    "-i",
    "--env",
    "NODE_OPTIONS=",
    "fixture-container",
    "node",
    "--input-type=module",
    "-",
  ]);
  assert.doesNotMatch(
    calls[0]!.args.join(" "),
    /fixture-master-key|authorization|Bearer/u,
  );
  assert.ok(calls[0]!.source?.includes("fixture-master-key"));
});
