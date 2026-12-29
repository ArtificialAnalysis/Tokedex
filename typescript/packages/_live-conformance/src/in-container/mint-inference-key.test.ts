import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type IncomingMessage, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "vitest";
import { bundleInContainerModuleV2 } from "../post-sdk/in-container-module-v2.js";
import { main, mintInferenceKey } from "./mint-inference-key.js";

type Seen = Readonly<{ method: string | undefined; url: string | undefined; authorization: string | undefined; body: unknown }>;

async function listening(handler: RequestListener): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function seen(request: IncomingMessage): Promise<Seen> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return { method: request.method, url: request.url, authorization: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
}

test("a key is minted on the control plane with the master key, for every model", async () => {
  let request: Seen | undefined;
  const { server, baseUrl } = await listening((incoming, response) => void (async () => {
    request = await seen(incoming);
    response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ id: "key_fixture", token: "aa-inference-fixture" }));
  })());
  try {
    assert.equal(await mintInferenceKey({ baseUrl, masterKey: "fixture-master", name: "fixture-gateway" }), "aa-inference-fixture");
    assert.deepEqual(request, {
      method: "POST",
      url: "/control/v1/inference-keys",
      authorization: "Bearer fixture-master",
      body: { name: "fixture-gateway", allowedModels: null, expiresIn: "1d" },
    });
  } finally {
    server.close();
  }
});

test("a refused or tokenless mint fails and prints nothing", async () => {
  for (const [status, body, message] of [
    [403, '{"error":{"code":"audit_disabled"}}', /minting an inference key returned 403: .*audit_disabled/u],
    [201, '{"id":"key_fixture","token":null}', /minting an inference key returned no token/u],
  ] as const) {
    const { server, baseUrl } = await listening((_request, response) => response.writeHead(status).end(body));
    const printed: string[] = [];
    try {
      await assert.rejects(main({ baseUrl, masterKey: "fixture-master", name: "fixture-gateway" }, (text) => printed.push(text)), message);
      assert.deepEqual(printed, []);
    } finally {
      server.close();
    }
  }
});

test("the bundled module runs from stdin with its input, prints only the token and imports nothing beyond node built-ins", async () => {
  const { server, baseUrl } = await listening((_request, response) => response.writeHead(201).end('{"token":"aa-inference-fixture"}'));
  try {
    const source = await bundleInContainerModuleV2(new URL("./mint-inference-key.ts", import.meta.url), { baseUrl, masterKey: "fixture-master", name: "fixture-gateway" });
    assert.doesNotMatch(source, /from\s*["'](?!node:)/u);
    const child = spawn(process.execPath, ["--input-type=module", "-"], { stdio: ["pipe", "pipe", "inherit"] });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stdin.end(source);
    const [code] = await once(child, "close") as [number];
    assert.equal(code, 0);
    assert.equal(stdout, "aa-inference-fixture");
  } finally {
    server.close();
  }
});
