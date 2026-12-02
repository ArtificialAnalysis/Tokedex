import { once } from "node:events";
import type { IncomingMessage as IncomingMessageType, Server } from "node:http";
import type { Server as ServerType } from "node:net";

export type IncomingMessage = IncomingMessageType;
export type HttpServer = Server;

/**
 * Bind a node server on the loopback interface and resolve its origin.
 * */
async function listenLoopback(
  server: HttpServer,
  port: number = 0,
): Promise<string> {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("loopback server did not report a TCP address");
  }
  return `http://127.0.0.1:${address.port}`;
}

function closeServer(server: Pick<ServerType, "close">): Promise<void> {
  return new Promise((resolveClose, rejectClose) => {
    server.close((error) => (error ? rejectClose(error) : resolveClose()));
  });
}

class HttpError extends Error {
  declare code: string;
  declare status: number;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Read a JSON request body under a byte limit.
 * */
async function readJsonBody(
  request: IncomingMessage,
  limitBytes: number,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > limitBytes) {
      throw new HttpError(
        413,
        "PayloadTooLarge",
        `request body exceeds ${limitBytes} bytes`,
      );
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "BadRequest", "request body is not valid JSON");
  }
}

export { HttpError, closeServer, listenLoopback, readJsonBody };
