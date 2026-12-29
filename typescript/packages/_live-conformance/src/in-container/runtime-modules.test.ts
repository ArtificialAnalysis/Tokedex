import assert from "node:assert/strict";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { main as stateFile } from "./state-file.js";
import { main as relayListener } from "./relay-listener.js";
import { main as refuseEgress } from "./refuse-egress.js";
import { main as relaySidecar } from "./relay-sidecar.js";
import {
  inContainerModuleV2,
  runInContainerModuleV2,
} from "../post-sdk/in-container-module-v2.js";

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test("state modules preserve private bytes, atomic publication and bounded cleanup", async () => {
  const root = await mkdtemp(join(tmpdir(), "container-state-"));
  const path = join(root, "config.json");
  try {
    await stateFile({ operation: "write", path, contents: "first" });
    let output = "";
    await stateFile({ operation: "inspect", path }, (text) => {
      output = text;
    });
    assert.deepEqual(JSON.parse(output), { contents: "first", mode: 0o600 });
    await stateFile({ operation: "publish", path, contents: "second" });
    await stateFile({ operation: "read", path }, (text) => {
      output = text;
    });
    assert.equal(output, "second");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(root), ["config.json"]);
    await mkdir(join(root, "nested"));
    await writeFile(join(root, "nested/file"), "fixture");
    await stateFile({ operation: "clear", path: root });
    assert.deepEqual(await readdir(root), []);
    await stateFile({ operation: "remove", path: root });
    await assert.rejects(readFile(path), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the relay listener accepts a delayed local listener and refuses an unavailable one within its deadline", async () => {
  const server = createServer();
  const origin = await listen(server);
  const port = Number(new URL(origin).port);
  await close(server);
  const timer = setTimeout(() => server.listen(port, "127.0.0.1"), 50);
  try {
    await relayListener({ host: "127.0.0.1", port });
  } finally {
    clearTimeout(timer);
    await close(server);
  }
  await assert.rejects(
    relayListener({ host: "127.0.0.1", port, deadlineMs: 50 }),
    /relay listener deadline exceeded/u,
  );
});

test("the egress probe refuses any reachable local response and accepts a refused connection", async () => {
  const server = createServer((_request, response) => {
    response.statusCode = 403;
    response.end();
  });
  const origin = await listen(server);
  try {
    await assert.rejects(
      refuseEgress({ url: origin, timeoutMs: 1_000 }),
      /unexpectedly reached/u,
    );
  } finally {
    await close(server);
  }
  await refuseEgress({ url: origin, timeoutMs: 1_000 });
});

test("the sidecar listens on its supplied nonzero port and refuses an occupied port", async () => {
  const reservation = createServer();
  const origin = await listen(reservation);
  const port = Number(new URL(origin).port);
  const input = { upstream: "http://127.0.0.1:1", port, host: "127.0.0.1" };
  let unexpected: Server | undefined;
  try {
    assert.notEqual(port, 0);
    await assert.rejects(async () => {
      unexpected = await relaySidecar(input);
    }, { code: "EADDRINUSE" });
  } finally {
    if (unexpected !== undefined) await close(unexpected);
    await close(reservation);
  }
  const sidecar = await relaySidecar(input);
  try {
    assert.equal((sidecar.address() as AddressInfo).port, port);
    await relayListener({ host: input.host, port, deadlineMs: 1_000 });
  } finally {
    await close(sidecar);
  }
});

test("the typed sidecar relays HTTP bytes and sealed headers without forwarding provider authorization", async () => {
  const upstream = createServer((request, response) => void (async () => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    assert.equal(body, "fixture body");
    assert.equal(request.headers.authorization, undefined);
    assert.equal(
      request.headers["x-tokedex-post-sdk-relay-capability"],
      "fixture-capability",
    );
    assert.equal(request.headers["anthropic-version"], "fixture-version");
    response.writeHead(201, { "content-type": "text/plain" });
    response.end("fixture reply");
  })());
  const origin = await listen(upstream);
  const sidecar = await relaySidecar({
    upstream: origin,
    port: 0,
    host: "127.0.0.1",
    listenDelayMs: 10,
  });
  try {
    const reply = await fetch(
      `http://127.0.0.1:${(sidecar.address() as AddressInfo).port}`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer placeholder",
          "x-tokedex-post-sdk-relay-capability": "fixture-capability",
          "anthropic-version": "fixture-version",
        },
        body: "fixture body",
      },
    );
    assert.equal(reply.status, 201);
    assert.equal(await reply.text(), "fixture reply");
  } finally {
    await close(sidecar);
    await close(upstream);
  }
});

test("a sidecar given an upstream file forwards each request to the upstream the file names then, and none while it is absent", async () => {
  const root = await mkdtemp(join(tmpdir(), "container-relay-upstream-"));
  const file = join(root, "upstream");
  const reply = (text: string) => createServer((_request, response) => { response.end(text); });
  const [first, second] = [reply("first call"), reply("second call")];
  const lines: string[] = [];
  const sidecar = await relaySidecar({ upstream: { file }, port: 0, host: "127.0.0.1" }, (line) => { lines.push(line); });
  const relayed = async () => {
    const response = await fetch(`http://127.0.0.1:${(sidecar.address() as AddressInfo).port}`, { method: "POST", body: "{}" });
    return [response.status, await response.text()];
  };
  try {
    assert.deepEqual(await relayed(), [502, "relay upstream unavailable"]);
    await writeFile(file, await listen(first));
    assert.deepEqual(await relayed(), [200, "first call"]);
    await writeFile(file, await listen(second));
    assert.deepEqual(await relayed(), [200, "second call"]);
    await rm(file);
    assert.deepEqual(await relayed(), [502, "relay upstream unavailable"]);
    assert.equal(lines.length, 2, "one line for each request the absent file refused");
    for (const line of lines) assert.match(line, /^relay sidecar: reading the upstream file failed: ENOENT: .*upstream'\n$/u);
  } finally {
    await close(sidecar);
    await close(first);
    await close(second);
    await rm(root, { recursive: true, force: true });
  }
});

test("the sidecar's log tells an upstream that refuses from a missing upstream file", async () => {
  const refusing = createServer();
  const upstream = await listen(refusing);
  await close(refusing);
  const lines: string[] = [];
  const sidecar = await relaySidecar({ upstream, port: 0, host: "127.0.0.1" }, (line) => { lines.push(line); });
  try {
    const response = await fetch(`http://127.0.0.1:${(sidecar.address() as AddressInfo).port}`, { method: "POST", body: "{}" });
    assert.deepEqual([response.status, await response.text()], [502, "relay upstream unavailable"]);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /^relay sidecar: forwarding to the upstream failed: .*ECONNREFUSED.*\n$/u);
  } finally {
    await close(sidecar);
  }
});

test("container module source and secret inputs travel only through stdin", async () => {
  const calls: { args: readonly string[]; source: string | undefined }[] = [];
  await runInContainerModuleV2({
    container: "fixture-container",
    user: "1000:1000",
    module: inContainerModuleV2("state-file"),
    input: {
      operation: "publish",
      path: "/qa/call.json",
      contents: "Bearer fixture-key",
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
    "--user",
    "1000:1000",
    "fixture-container",
    "node",
    "--input-type=module",
    "-",
  ]);
  assert.doesNotMatch(
    calls[0]!.args.join(" "),
    /fixture-key|authorization|Bearer/u,
  );
  assert.ok(calls[0]!.source?.includes("Bearer fixture-key"));
});
