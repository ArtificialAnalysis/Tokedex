export type CapturedProcessOutput = { stdout: string; stderr: string };
export type ProcessChild = {
  pid?: number | undefined;
  stdout?: Readable | null;
  stderr?: Readable | null;
  kill: (signal?: NodeJS.Signals) => boolean;
  once: {
    (event: "error", listener: (error: Error) => void): unknown;
    (
      event: "close",
      listener: (code: number | null, signal: NodeJS.Signals | null) => void,
    ): unknown;
  };
};
export type ProcessOptions = {
  captureOutput?: (output: CapturedProcessOutput) => Promise<void> | void;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  secrets?: string[];
  signal?: AbortSignal;
  spawnProcess?: (
    command: string,
    args: string[],
    options: SpawnOptions,
  ) => ProcessChild;
  maxOutputBytes?: number;
  processTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  /** Whether a stdout line is the client's terminal failure event. */
  terminalFailureEvent?: (line: string) => boolean;
  /**
   * The exit code a stdout line announces as the client's last word. A client
   * that announced its exit and is still running a grace period later is
   * stopped and settles as the exit it announced.
   */
  announcedExit?: (line: string) => number | undefined;
  /**
   * How long the client may run on after its terminal failure event, or after
   * it announced its exit.
   */
  exitGraceMs?: number;
};
import { spawn } from "node:child_process";
import { INTEGRATION_ROOT } from "../config/paths.ts";
import { ROUTER_BEARERS } from "../targets/bearer.ts";
import type { Readable } from "node:stream";
import type { SpawnOptions } from "node:child_process";

const MAX_OUTPUT_BYTES = 1_000_000;
const PROCESS_TIMEOUT_MS = 120_000;
const PROCESS_SHUTDOWN_TIMEOUT_MS = 5_000;
const EXIT_GRACE_MS = 10_000;
const DIAGNOSTIC_TAIL_CHARS = 4_000;
const LOCAL_BYPASS = "localhost,127.0.0.1,::1";
// Every local bearer grammar, unanchored and global for redaction.
const LOCAL_BEARER_PATTERN = new RegExp(
  ROUTER_BEARERS.map((pattern) => pattern.source.replace(/^\^|\$$/gu, "")).join(
    "|",
  ),
  "gu",
);
const SMOKE_ENVIRONMENT_ALLOWLIST = [
  "APPDATA",
  "COMSPEC",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "LOCALAPPDATA",
  "LOGNAME",
  "PATH",
  "PATHEXT",
  "SHELL",
  "SystemDrive",
  "SystemRoot",
  "TEMP",
  "TERM",
  "TMP",
  "TMPDIR",
  "TZ",
  "USER",
  "USERPROFILE",
  "WINDIR",
];

class AgentCliSmokeError extends Error {
  /** The client's own redacted output, when it ran and exited unsuccessfully. */
  readonly output: string | undefined;
  /**
   * The redacted end of the client's output when the harness stopped it.
   * Diagnostic evidence only: nothing classifies a cell by it.
   */
  readonly diagnosticTail: string | undefined;
  /** The client printed its terminal failure event and then did not exit. */
  readonly exitHang: boolean;
  /**
   * The client announced this failed exit, then was stopped for not exiting.
   * It fails as the exit it announced; this only marks that it lingered.
   */
  readonly lingered: boolean;

  constructor(
    message: string,
    output?: string,
    {
      diagnosticTail,
      exitHang = false,
      lingered = false,
    }: { diagnosticTail?: string; exitHang?: boolean; lingered?: boolean } = {},
  ) {
    super(message);
    this.name = "AgentCliSmokeError";
    this.output = output;
    this.diagnosticTail = diagnosticTail;
    this.exitHang = exitHang;
    this.lingered = lingered;
  }
}

/** How runProcess reports a client that exited unsuccessfully. */
function failedMessage(
  command: string,
  exit: string,
  output: string,
  terminalFailureEvent?: (line: string) => boolean,
) {
  // Copilot can emit a large usage checkpoint after its gateway error.
  const failure =
    output.length > 4_000 && terminalFailureEvent
      ? output.split(/\r?\n/u).findLast(terminalFailureEvent)
      : undefined;
  return `${command} failed (${exit}): ${failure?.slice(0, 4_000) || output.slice(-4_000)}`;
}

function redact(value: unknown, secrets: string[] = []) {
  let result = String(value);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) {
      result = result.split(secret).join("[redacted]");
    }
  }
  return result.replace(LOCAL_BEARER_PATTERN, "[redacted]");
}

function smokeEnvironment(source = process.env) {
  const environment: NodeJS.ProcessEnv = {};
  for (const name of SMOKE_ENVIRONMENT_ALLOWLIST) {
    if (typeof source[name] === "string") {
      environment[name] = source[name];
    }
  }
  environment.CI = "true";
  environment.NO_PROXY = LOCAL_BYPASS;
  environment.OTEL_SDK_DISABLED = "true";
  environment.no_proxy = LOCAL_BYPASS;
  return environment;
}

function terminateProcessTree(
  child: ProcessChild,
  terminationSignal: NodeJS.Signals,
) {
  if (
    process.platform === "win32" &&
    typeof child.pid === "number" &&
    Number.isInteger(child.pid) &&
    child.pid > 0
  ) {
    try {
      const taskkill = spawn(
        "taskkill",
        ["/PID", String(child.pid), "/T", "/F"],
        {
          stdio: "ignore",
          windowsHide: true,
        },
      );
      taskkill.once("error", () => {
        try {
          child.kill(terminationSignal);
        } catch {
          // The direct child also closed before the fallback signal.
        }
      });
      taskkill.unref();
      return;
    } catch {
      // Fall back to the direct child when taskkill is unavailable.
    }
  }
  if (
    process.platform !== "win32" &&
    typeof child.pid === "number" &&
    Number.isInteger(child.pid) &&
    child.pid > 0
  ) {
    try {
      process.kill(-child.pid, terminationSignal);
      return;
    } catch {
      // The group may have closed concurrently or failed to initialize.
    }
  }
  try {
    child.kill(terminationSignal);
  } catch {
    // The direct child already exited between the check and the signal.
  }
}

function runProcess(
  command: string,
  args: string[],
  {
    captureOutput = undefined,
    cwd = INTEGRATION_ROOT,
    env = smokeEnvironment(),
    secrets = [],
    signal = undefined,
    spawnProcess = spawn,
    maxOutputBytes = MAX_OUTPUT_BYTES,
    processTimeoutMs = PROCESS_TIMEOUT_MS,
    shutdownTimeoutMs = PROCESS_SHUTDOWN_TIMEOUT_MS,
    terminalFailureEvent = undefined,
    announcedExit = undefined,
    exitGraceMs = EXIT_GRACE_MS,
  }: ProcessOptions = {},
): Promise<{ output: string }> {
  return new Promise((resolveRun, rejectRun) => {
    if (signal?.aborted) {
      rejectRun(new AgentCliSmokeError(`${command} was interrupted`));
      return;
    }
    let child;
    try {
      child = spawnProcess(command, args, {
        cwd,
        detached: process.platform !== "win32",
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      rejectRun(
        new AgentCliSmokeError(
          `could not start ${command}: ${redact(
            error instanceof Error ? error.message : String(error),
            secrets,
          )}`,
        ),
      );
      return;
    }
    const chunks: Buffer[] = [];
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    let stopError: AgentCliSmokeError | undefined;
    let shutdownTimeout: ReturnType<typeof setTimeout> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let exitGrace: ReturnType<typeof setTimeout> | undefined;
    // The exit code the client announced, once it was stopped for lingering.
    let stoppedAfterExit: number | undefined;
    let announced = false;
    let pendingLine = "";
    function abort() {
      requestStop(new AgentCliSmokeError(`${command} was interrupted`));
    }
    const removeAbort = () => signal?.removeEventListener("abort", abort);
    const finish = (error: Error | undefined, result?: { output: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(shutdownTimeout);
      clearTimeout(exitGrace);
      removeAbort();
      Promise.resolve()
        .then(() =>
          captureOutput?.({
            stdout: redact(
              Buffer.concat(stdoutChunks).toString("utf8"),
              secrets,
            ),
            stderr: redact(
              Buffer.concat(stderrChunks).toString("utf8"),
              secrets,
            ),
          }),
        )
        .then(() => {
          if (error === undefined && result !== undefined) resolveRun(result);
          else rejectRun(error);
        }, rejectRun);
    };
    const detachOutput = () => {
      for (const stream of [child.stdout, child.stderr]) {
        stream?.removeListener("data", appendStdout);
        stream?.removeListener("data", appendStderr);
        stream?.destroy();
      }
    };
    const requestStop = (error: AgentCliSmokeError) => {
      if (stopError !== undefined) return;
      stopError = error;
      terminateProcessTree(child, "SIGTERM");
      shutdownTimeout = setTimeout(() => {
        terminateProcessTree(child, "SIGKILL");
        detachOutput();
        finishStopped();
      }, shutdownTimeoutMs);
    };
    // A stopped client settles as the exit it announced, if it announced one.
    const finishStopped = () => {
      if (stoppedAfterExit === undefined) {
        finish(stoppedError());
        return;
      }
      const output = redact(Buffer.concat(chunks).toString("utf8"), secrets);
      if (stoppedAfterExit === 0) {
        finish(undefined, { output });
        return;
      }
      finish(
        new AgentCliSmokeError(
          failedMessage(
            command,
            `exit ${String(stoppedAfterExit)}`,
            output,
            terminalFailureEvent,
          ),
          output,
          { lingered: true },
        ),
      );
    };
    const stoppedError = () => {
      const stopped = stopError as AgentCliSmokeError;
      return new AgentCliSmokeError(stopped.message, stopped.output, {
        diagnosticTail: redact(
          Buffer.concat(chunks).toString("utf8"),
          secrets,
        ).slice(-DIAGNOSTIC_TAIL_CHARS),
        exitHang: stopped.exitHang,
      });
    };
    const watchExitEvents = (chunk: Buffer) => {
      if (
        announced ||
        (terminalFailureEvent === undefined && announcedExit === undefined)
      )
        return;
      const lines = (pendingLine + chunk.toString("utf8")).split("\n");
      pendingLine = lines.pop() ?? "";
      for (const line of lines) {
        const code = announcedExit?.(line);
        if (code !== undefined) {
          // The client's last word replaces any failure grace already running.
          announced = true;
          clearTimeout(exitGrace);
          exitGrace = setTimeout(() => {
            stoppedAfterExit = code;
            requestStop(
              new AgentCliSmokeError(
                `${command} did not exit ${String(exitGraceMs)} ms after announcing exit ${String(code)}`,
              ),
            );
          }, exitGraceMs);
          return;
        }
        if (exitGrace === undefined && terminalFailureEvent?.(line) === true) {
          exitGrace = setTimeout(() => {
            requestStop(
              new AgentCliSmokeError(
                `${command} did not exit ${String(exitGraceMs)} ms after its terminal failure event`,
                undefined,
                { exitHang: true },
              ),
            );
          }, exitGraceMs);
        }
      }
    };
    const append = (chunk: Buffer, streamChunks: Buffer[]) => {
      if (stopError !== undefined) {
        // Preserve bounded diagnostic output flushed while the child stops.
        if (
          captureOutput !== undefined &&
          bytes + chunk.byteLength <= maxOutputBytes
        ) {
          bytes += chunk.byteLength;
          streamChunks.push(chunk);
        }
        return;
      }
      bytes += chunk.byteLength;
      if (bytes > maxOutputBytes) {
        requestStop(
          new AgentCliSmokeError(
            `${command} exceeded the bounded smoke output limit`,
          ),
        );
        return;
      }
      chunks.push(chunk);
      if (captureOutput !== undefined) streamChunks.push(chunk);
    };
    const appendStdout = (chunk: Buffer) => {
      append(chunk, stdoutChunks);
      if (stopError === undefined) watchExitEvents(chunk);
    };
    const appendStderr = (chunk: Buffer) => append(chunk, stderrChunks);
    child.stdout?.on("data", appendStdout);
    child.stderr?.on("data", appendStderr);
    child.once("error", (error) => {
      if (stopError !== undefined) return;
      finish(
        new AgentCliSmokeError(
          `could not start ${command}: ${redact(error.message, secrets)}`,
        ),
      );
    });
    child.once("close", (code, exitSignal) => {
      const output = redact(Buffer.concat(chunks).toString("utf8"), secrets);
      if (stopError !== undefined) {
        finishStopped();
        return;
      }
      if (code === 0) {
        finish(undefined, { output });
        return;
      }
      finish(
        new AgentCliSmokeError(
          failedMessage(
            command,
            exitSignal === null
              ? `exit ${String(code)}`
              : `signal ${exitSignal}`,
            output,
            terminalFailureEvent,
          ),
          output,
        ),
      );
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    if (!settled) {
      timeout = setTimeout(() => {
        requestStop(new AgentCliSmokeError(timedOutMessage(command)));
      }, processTimeoutMs);
    }
  });
}

/** How runProcess reports a process it stopped at its timeout. */
function timedOutMessage(command: string) {
  return `${command} timed out`;
}

/** A signal that aborts when any of the given ones does. */
function anySignal(...signals: (AbortSignal | undefined)[]) {
  return AbortSignal.any(
    signals.filter((signal): signal is AbortSignal => signal !== undefined),
  );
}

export {
  AgentCliSmokeError,
  LOCAL_BYPASS,
  anySignal,
  redact,
  runProcess,
  smokeEnvironment,
  terminateProcessTree,
  timedOutMessage,
};
