import type { ChildProcess } from 'node:child_process';

const LISTENING = /(?:^|\n)tokedex-gateway listening on http:\/\/127\.0\.0\.1:(\d+)(?: \(|\r?\n)/u;

/** Captures startup output from spawn through close and reads the child's bound port. */
export function observeBuiltCli(child: ChildProcess) {
  let stdout = '';
  let stderr = '';
  let output = '';
  let spawnError: Error | undefined;
  let closed = false;
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); output += chunk.toString(); });
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); output += chunk.toString(); });
  child.once('error', (error) => { spawnError = error; });
  child.once('close', () => { closed = true; });

  function waitForListening({ signal, timeoutMs }: {
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {}): Promise<number> {
    return new Promise((resolve, reject) => {
      function cleanup() {
        clearTimeout(timer);
        child.stdout?.off('data', check);
        child.off('close', check);
        signal?.removeEventListener('abort', check);
      }
      function fail(reason: string) {
        cleanup();
        reject(new Error(`built CLI ${reason}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }
      function check() {
        if (signal?.aborted) return fail('startup cancelled before listening');
        if (closed) return fail(`exited before listening (${spawnError?.message ?? child.exitCode ?? child.signalCode})`);
        const port = Number(LISTENING.exec(stdout)?.[1]);
        if (port > 0 && port <= 65_535) {
          cleanup();
          resolve(port);
        }
      }
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => fail(`did not listen within ${timeoutMs}ms`), timeoutMs);
      child.stdout?.on('data', check);
      child.once('close', check);
      signal?.addEventListener('abort', check, { once: true });
      check();
    });
  }
  return { child, output: () => output, waitForListening };
}

/**
 * Runs the relay calls of a shared built CLI, whose call binding holds one
 * call at a time. A case that outlives its test would otherwise remove the
 * next case's binding in its own cleanup, and the next case would fail in its
 * place. A call that overlaps another fails at once and names the case still
 * running.
 */
export function exclusiveRelayCalls(): <Result>(id: string, call: () => Promise<Result>) => Promise<Result> {
  let runningId: string | undefined;
  return async (id, call) => {
    if (runningId !== undefined) throw new Error(`the shared built CLI is still running the relay call of ${runningId}, whose case has not finished its cleanup; ${id} cannot start`);
    runningId = id;
    try { return await call(); }
    finally { runningId = undefined; }
  };
}
