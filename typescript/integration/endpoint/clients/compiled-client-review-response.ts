import { parseSse } from "../../../packages/codecs/dist/shared/sse.js";

const MAX_RESPONSE_BYTES = 1_048_576;

/** Transparent, bounded metadata tap; it never fetches or persists native wire. */
export function createClientReviewResponseObserver(providerDialectId: string) {
  let lastResponseId: string | undefined;
  return Object.freeze({
    get lastResponseId() {
      return lastResponseId;
    },
    wrap(response: Response) {
      if (providerDialectId !== "openai.responses" || !response.ok)
        return response;
      if (response.body === null)
        throw new Error("client native response metadata missing");
      const chunks: Buffer[] = [];
      let bytes = 0;
      const stream =
        response.headers.get("content-type")?.includes("text/event-stream") ===
        true;
      const body = response.body.pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            bytes += chunk.byteLength;
            if (bytes > MAX_RESPONSE_BYTES)
              throw new Error(
                "client native response exceeds reviewed observation bound",
              );
            chunks.push(Buffer.from(chunk));
            controller.enqueue(chunk);
          },
          async flush() {
            const wire = Buffer.concat(chunks);
            let id: string | undefined;
            let completed = false;
            let phase = 0;
            let done = false;
            const observe = (value: unknown, final: boolean) => {
              if (
                !isRecord(value) ||
                typeof value.id !== "string" ||
                value.id.length === 0 ||
                value.id.length > 256 ||
                (id !== undefined && id !== value.id)
              )
                throw new Error("client native response identity invalid");
              id = value.id;
              completed ||= final;
            };
            if (stream) {
              for await (const event of parseSse(new Blob([wire]).stream())) {
                if (event.data === "[DONE]") {
                  if (done || phase !== 2)
                    throw new Error(
                      "client native response terminal order invalid",
                    );
                  done = true;
                  continue;
                }
                let frame: unknown;
                try {
                  frame = JSON.parse(event.data);
                } catch {
                  throw new Error("client native response framing invalid");
                }
                if (!isRecord(frame))
                  throw new Error("client native response framing invalid");
                if (
                  done ||
                  phase === 2 ||
                  ["error", "response.failed", "response.incomplete"].some(
                    (type) => type === frame.type,
                  )
                )
                  throw new Error("client native response terminal invalid");
                if (frame.type === "response.created") {
                  if (
                    phase !== 0 ||
                    (isRecord(frame.response)
                      ? frame.response.status
                      : undefined) !== "in_progress"
                  )
                    throw new Error("client native response creation invalid");
                  observe(frame.response, false);
                  phase = 1;
                } else if (frame.type === "response.completed") {
                  if (
                    phase !== 1 ||
                    (isRecord(frame.response)
                      ? frame.response.status
                      : undefined) !== "completed"
                  )
                    throw new Error(
                      "client native response completion invalid",
                    );
                  observe(frame.response, true);
                  phase = 2;
                } else if (phase !== 1)
                  throw new Error("client native response creation missing");
              }
            } else {
              let value: unknown;
              try {
                value = JSON.parse(wire.toString("utf8"));
              } catch {
                throw new Error("client native response framing invalid");
              }
              observe(
                value,
                isRecord(value) &&
                  value.object === "response" &&
                  value.status === "completed",
              );
            }
            if (!completed || id === undefined)
              throw new Error(
                "client native response terminal identity missing",
              );
            lastResponseId = id;
          },
        }),
      );
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
