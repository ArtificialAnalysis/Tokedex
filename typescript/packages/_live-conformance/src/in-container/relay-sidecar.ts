import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";

export type RelaySidecarInput = Readonly<{
  /**
   * Where requests go: one URL for the sidecar's life, or a file that names
   * the upstream of the call in flight and is absent between calls.
   */
  upstream: string | Readonly<{ file: string }>;
  port: number;
  host?: string;
  listenDelayMs?: number;
  neverListen?: boolean;
}>;

/** The messages of an error and of the causes it wraps: `fetch` reports a network failure only in its cause. */
function failureText(error: unknown): string {
  const messages: string[] = [];
  for (let current = error; current instanceof Error; current = current.cause) {
    const code = (current as NodeJS.ErrnoException).code;
    messages.push(
      code === undefined || current.message.includes(code)
        ? current.message
        : `${code} ${current.message}`.trim(),
    );
  }
  return messages.length === 0 ? String(error) : messages.join(": ");
}

/**
 * Every failure answers 502, so `log` is what tells a harness that named no
 * upstream from a host relay that refused: a line for each failure names the
 * step that failed. It goes to stderr, which the sidecar's container logs keep.
 */
export async function main(
  input: RelaySidecarInput,
  log: (line: string) => void = (line) => {
    process.stderr.write(line);
  },
): Promise<Server> {
  if (!Number.isInteger(input.port) || !input.upstream)
    throw new Error("sealed Docker relay sidecar is incomplete");
  const server = createServer((request, response) => void (async () => {
    let step = "reading the request";
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request)
        chunks.push(
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string),
        );
      const headers: Record<string, string> = {
        "content-type": String(
          request.headers["content-type"] ?? "application/json",
        ),
        "x-tokedex-post-sdk-auth-shape": String(
          request.headers["x-tokedex-post-sdk-auth-shape"] ?? "",
        ),
        "x-tokedex-post-sdk-relay-capability": String(
          request.headers["x-tokedex-post-sdk-relay-capability"] ?? "",
        ),
      };
      if (typeof request.headers["anthropic-version"] === "string")
        headers["anthropic-version"] = request.headers["anthropic-version"];
      let target: string;
      if (typeof input.upstream === "string") target = input.upstream;
      else {
        step = "reading the upstream file";
        target = await readFile(input.upstream.file, "utf8");
      }
      step = "forwarding to the upstream";
      const upstream = await fetch(target, {
        method: request.method ?? "POST",
        headers,
        body: Buffer.concat(chunks),
      });
      response.statusCode = upstream.status;
      for (const [name, value] of upstream.headers)
        response.setHeader(name, value);
      if (upstream.body === null) response.end();
      else Readable.fromWeb(upstream.body as ReadableStream).pipe(response);
    } catch (error) {
      log(`relay sidecar: ${step} failed: ${failureText(error)}\n`);
      response.writeHead(502).end("relay upstream unavailable");
    }
  })());
  if (input.neverListen) {
    const timer = setInterval(() => {}, 1_000);
    server.once("close", () => clearInterval(timer));
  } else {
    if (input.listenDelayMs !== undefined)
      await new Promise((resolve) => setTimeout(resolve, input.listenDelayMs));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(input.port, input.host ?? "0.0.0.0", resolve);
    });
  }
  return server;
}
