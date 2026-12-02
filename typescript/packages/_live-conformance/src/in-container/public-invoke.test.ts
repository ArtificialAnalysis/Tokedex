import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { bundleInContainerModuleV2 } from "../post-sdk/in-container-module-v2.js";
import { main, type PublicInvokeReport } from "./public-invoke.js";

async function listening(handler: RequestListener): Promise<{ server: Server; url: string }> {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions` };
}

async function invoke(handler: RequestListener): Promise<{ report: PublicInvokeReport; printed: string[]; kept: string; error?: Error }> {
  const { server, url } = await listening(handler);
  const directory = await mkdtemp(join(tmpdir(), "public-invoke-"));
  const reportPath = join(directory, "report.json");
  const printed: string[] = [];
  try {
    let error: Error | undefined;
    try {
      await main({ url, headers: { "content-type": "application/json" }, body: "{}", reportPath }, (text) => printed.push(text));
    } catch (caught) {
      error = caught as Error;
    }
    const kept = await readFile(reportPath, "utf8");
    return { report: JSON.parse(kept) as PublicInvokeReport, printed, kept, ...(error === undefined ? {} : { error }) };
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test("a complete body is printed and kept with what the transport said about it", async () => {
  const { report, printed, kept } = await invoke((_request, response) => response.end('{"choices":[]}'));
  assert.equal(Buffer.from(report.body, "base64").toString("utf8"), '{"choices":[]}');
  assert.deepEqual([report.status, report.contentLength, report.transferEncoding, report.complete, report.bytes], [200, "14", null, true, 14]);
  assert.ok(report.events.some((event) => event.startsWith("end@")));
  assert.deepEqual(printed, [kept]);
});

test("a response cut off mid-body is reported incomplete, with its abort", async () => {
  const { report } = await invoke((_request, response) => {
    response.writeHead(200, { "content-length": "100" });
    response.write("partial");
    setTimeout(() => response.socket?.destroy(), 20);
  });
  assert.deepEqual([report.status, report.contentLength, report.complete, report.bytes], [200, "100", false, 7]);
  assert.ok(report.events.some((event) => event.startsWith("aborted@") || event.startsWith("error:")), report.events.join(","));
  assert.ok(!report.events.some((event) => event.startsWith("end@")));
});

test("a non-200 answer is kept but not printed, and fails the client", async () => {
  const { report, printed, error } = await invoke((_request, response) => { response.statusCode = 502; response.end("bad gateway"); });
  assert.equal(report.status, 502);
  assert.deepEqual(printed, []);
  assert.match(error?.message ?? "", /compiled Docker request returned 502: bad gateway/u);
});

test("the bundled module runs from stdin with its input and imports nothing beyond node built-ins", async () => {
  const { server, url } = await listening((_request, response) => response.end('{"choices":[]}'));
  const directory = await mkdtemp(join(tmpdir(), "public-invoke-bundle-"));
  try {
    const source = await bundleInContainerModuleV2(new URL("./public-invoke.ts", import.meta.url), {
      url, headers: { authorization: "Bearer fixture-master" }, body: "{}", reportPath: join(directory, "report.json"),
    });
    assert.doesNotMatch(source, /from\s*["'](?!node:)/u);
    const child = spawn(process.execPath, ["--input-type=module", "-"], { stdio: ["pipe", "pipe", "inherit"] });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stdin.end(source);
    const [code] = await once(child, "close") as [number];
    assert.equal(code, 0);
    assert.equal(Buffer.from((JSON.parse(stdout) as PublicInvokeReport).body, "base64").toString("utf8"), '{"choices":[]}');
  } finally {
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
