import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";

export type RelaySidecarInput = Readonly<{
  upstream: string;
  port: number;
  host?: string;
  listenDelayMs?: number;
  neverListen?: boolean;
}>;

export async function main(input: RelaySidecarInput): Promise<Server> {
  if (!Number.isInteger(input.port) || !input.upstream)
    throw new Error("sealed Docker relay sidecar is incomplete");
  const server = createServer(async (request, response) => {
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
      const upstream = await fetch(input.upstream, {
        method: request.method ?? "POST",
        headers,
        body: Buffer.concat(chunks),
      });
      response.statusCode = upstream.status;
      for (const [name, value] of upstream.headers)
        response.setHeader(name, value);
      if (upstream.body === null) response.end();
      else Readable.fromWeb(upstream.body as ReadableStream).pipe(response);
    } catch {
      response.writeHead(502).end("relay upstream unavailable");
    }
  });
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
