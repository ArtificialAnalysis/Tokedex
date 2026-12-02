import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "vitest";

import { startupRefusal } from "./stale-store-gateway-fixture.js";

/** A child running `source`, with its output collected as the fixture collects a gateway's. */
function child(source: string) {
  const started = spawn(process.execPath, ["-e", source], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  started.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  started.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  const exited = new Promise<number | null>((resolve, reject) => { started.once("exit", resolve); started.once("error", reject); });
  return { child: started, exited, output: () => output };
}

test("a startup refusal is the process exiting, however long startup takes first", async () => {
  // It logs the refusal and exits only after a pause, as a loaded startup does.
  const slow = child("setTimeout(() => { console.error('observability store migration failed'); process.exit(1); }, 300)");
  assert.equal(await startupRefusal({ ...slow, deadlineMs: 2_000 }), 1);
});

test("a startup that announces a listener fails as not refusing, without waiting for the deadline", async () => {
  const listening = child("console.log('tokedex-gateway listening on http://127.0.0.1:4000'); setInterval(() => {}, 1_000)");
  try {
    await assert.rejects(startupRefusal({ ...listening, deadlineMs: 30_000 }), /failed migration listened instead of refusing/u);
  } finally {
    listening.child.kill("SIGKILL");
  }
});

test("a startup that neither refuses nor listens fails at the deadline", async () => {
  const hung = child("setInterval(() => {}, 1_000)");
  try {
    await assert.rejects(startupRefusal({ ...hung, deadlineMs: 300 }), /failed migration did not refuse within 0\.3s/u);
  } finally {
    hung.child.kill("SIGKILL");
  }
});
