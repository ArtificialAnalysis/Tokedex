import { writeFileSync } from "node:fs";
import { Agent, request } from "node:http";

export type PublicInvokeInput = Readonly<{
  url: string;
  headers: Readonly<Record<string, string>>;
  body: string;
  reportPath: string;
}>;

export type PublicInvokeReport = Readonly<{
  status: number;
  contentLength: string | null;
  transferEncoding: string | null;
  complete: boolean;
  events: readonly string[];
  bytes: number;
  body: string;
}>;

/** Sends the public request and reports what the transport delivered, whole or not. */
export function invokePublicRequest(input: Omit<PublicInvokeInput, "reportPath">): Promise<PublicInvokeReport> {
  const startedAt = performance.now();
  const at = () => Math.round(performance.now() - startedAt);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const events: string[] = [];
    const outgoing = request(input.url, { method: "POST", headers: input.headers, agent: new Agent({ keepAlive: false }) }, (response) => {
      events.push(`headers@${at()}`);
      response.socket.once("close", () => events.push(`socket-close@${at()}`));
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("aborted", () => events.push(`aborted@${at()}`));
      response.on("error", (error: NodeJS.ErrnoException) => events.push(`error:${error.code ?? error.message}@${at()}`));
      response.on("end", () => events.push(`end@${at()}`));
      response.on("close", () => {
        const body = Buffer.concat(chunks);
        resolve({
          status: response.statusCode ?? 0,
          contentLength: response.headers["content-length"] ?? null,
          transferEncoding: response.headers["transfer-encoding"] ?? null,
          complete: response.complete,
          events,
          bytes: body.length,
          body: body.toString("base64"),
        });
      });
    });
    outgoing.once("error", reject);
    outgoing.end(input.body);
  });
}

/** Keeps a copy of the report inside the container, then prints it for the host. */
export async function main(input: PublicInvokeInput, write: (text: string) => void = (text) => { process.stdout.write(text); }): Promise<void> {
  const report = await invokePublicRequest(input);
  const encoded = JSON.stringify(report);
  writeFileSync(input.reportPath, encoded);
  if (report.status !== 200) throw new Error(`compiled Docker request returned ${report.status}: ${Buffer.from(report.body, "base64").toString("utf8")}`);
  write(encoded);
}
