import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

import {
  AgentCliSmokeError,
  redact,
  terminateProcessTree,
  timedOutMessage,
} from "./process.ts";
import { isRecord } from "./types.ts";

const MAX_OUTPUT_BYTES = 1_000_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;

type AcpOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
  processTimeoutMs: number;
  secrets?: string[];
  signal?: AbortSignal;
};

/**
 * One prompt through an agent that serves the Agent Client Protocol on
 * stdio (Mirror's `acp` mode, which reports each tool call it runs where its
 * `exec` mode prints only the answer): initialize, open a session in the
 * workspace, send the prompt, and keep every message the agent writes until
 * the prompt's response. The client offers no file system or terminal of its
 * own, so the agent runs its tools itself, and it refuses any request the
 * agent makes of it. Returns the agent's messages, one JSON-RPC message a
 * line, redacted.
 */
function runAcpPrompt(
  command: string,
  args: string[],
  { cwd, env, prompt, processTimeoutMs, secrets = [], signal }: AcpOptions,
): Promise<{ output: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, {
      cwd,
      detached: process.platform !== "win32",
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const lines: string[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let failure: AgentCliSmokeError | undefined;
    let prompted = false;
    let nextId = 0;
    const pending = new Map<
      number,
      (message: Record<string, unknown>) => void
    >();
    const output = () => redact(lines.join("\n"), secrets);
    const stop = (error?: AgentCliSmokeError) => {
      failure ??= error;
      child.stdin.end();
      terminateProcessTree(child, "SIGTERM");
      setTimeout(
        () => terminateProcessTree(child, "SIGKILL"),
        SHUTDOWN_TIMEOUT_MS,
      ).unref();
    };
    const send = (message: Record<string, unknown>) => {
      if (child.stdin.writable)
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`,
        );
    };
    const call = (method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolveCall, rejectCall) => {
        nextId += 1;
        const id = nextId;
        pending.set(id, (message) => {
          if (isRecord(message.result)) resolveCall(message.result);
          else
            rejectCall(
              new AgentCliSmokeError(
                `${command} answered ${method} with ${redact(JSON.stringify(message.error ?? message), secrets)}`,
                output(),
              ),
            );
        });
        send({ id, method, params });
      });
    const timeout = setTimeout(
      () => stop(new AgentCliSmokeError(timedOutMessage(command), output())),
      processTimeoutMs,
    );
    const abort = () =>
      stop(new AgentCliSmokeError(`${command} was interrupted`, output()));
    signal?.addEventListener("abort", abort, { once: true });
    createInterface({ input: child.stdout }).on("line", (line) => {
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > MAX_OUTPUT_BYTES) {
        stop(
          new AgentCliSmokeError(
            `${command} exceeded the bounded smoke output limit`,
          ),
        );
        return;
      }
      lines.push(line);
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(message) || typeof message.id !== "number") return;
      if (typeof message.method === "string") {
        send({
          id: message.id,
          error: { code: -32601, message: "the harness serves no requests" },
        });
        return;
      }
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.reduce((total, part) => total + part.byteLength, 0) < 65_536)
        stderr.push(chunk);
    });
    child.stdin.on("error", () => {});
    child.once("error", (error) =>
      stop(
        new AgentCliSmokeError(
          `could not start ${command}: ${redact(error.message, secrets)}`,
        ),
      ),
    );
    child.once("close", (code, exitSignal) => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      if (failure !== undefined) {
        rejectRun(failure);
        return;
      }
      if (prompted) {
        resolveRun({ output: output() });
        return;
      }
      const stderrTail = redact(
        Buffer.concat(stderr).toString("utf8"),
        secrets,
      );
      rejectRun(
        new AgentCliSmokeError(
          `${command} exited (${exitSignal ?? `exit ${String(code)}`}) before answering its prompt: ${stderrTail.slice(-4_000)}`,
          output(),
        ),
      );
    });
    void (async () => {
      await call("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      });
      const session = await call("session/new", { cwd, mcpServers: [] });
      await call("session/prompt", {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: prompt }],
      });
      prompted = true;
      stop();
    })().catch((error: unknown) =>
      stop(
        error instanceof AgentCliSmokeError
          ? error
          : new AgentCliSmokeError(String(error), output()),
      ),
    );
  });
}

export { runAcpPrompt };
