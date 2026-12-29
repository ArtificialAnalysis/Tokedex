import { crc32 } from "node:zlib";
import { converseEvents } from "./provider-streams.js";

import { awsEventStreamString, decodeAwsEventStream } from "@tokedex/core/provider-utils";

/**
 * Bedrock InvokeModelWithResponseStream frames its answer as AWS event-stream
 * messages, each `chunk` event carrying one Messages event as base64 JSON in a
 * `bytes` field. The double serves a fixture in that framing and records one
 * by reading the frames back as the server-sent events they carry.
 * https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_InvokeModelWithResponseStream.html
 */
const AWS_EVENT_STREAM_CONTENT_TYPE = "application/vnd.amazon.eventstream";

// One message: a 12-byte prelude (total length, headers length, their CRC),
// string headers (type 7), the payload and a CRC over everything before it.
function frame(headers: Readonly<Record<string, string>>, payload: Uint8Array): Uint8Array {
  const encoded = Object.entries(headers).map(([name, value]) => {
    const nameBytes = Buffer.from(name, "utf8");
    const valueBytes = Buffer.from(value, "utf8");
    const header = Buffer.alloc(1 + nameBytes.length + 1 + 2 + valueBytes.length);
    header.writeUInt8(nameBytes.length, 0);
    nameBytes.copy(header, 1);
    header.writeUInt8(7, 1 + nameBytes.length);
    header.writeUInt16BE(valueBytes.length, 2 + nameBytes.length);
    valueBytes.copy(header, 4 + nameBytes.length);
    return header;
  });
  const headerBytes = Buffer.concat(encoded);
  const total = 12 + headerBytes.length + payload.byteLength + 4;
  const message = Buffer.alloc(total);
  message.writeUInt32BE(total, 0);
  message.writeUInt32BE(headerBytes.length, 4);
  message.writeUInt32BE(crc32(message.subarray(0, 8)), 8);
  headerBytes.copy(message, 12);
  Buffer.from(payload).copy(message, 12 + headerBytes.length);
  message.writeUInt32BE(crc32(message.subarray(0, total - 4)), total - 4);
  return message;
}

/** Each server-sent event's `data` text, in order. */
function sseData(stream: string): string[] {
  return stream
    .split(/\r?\n\r?\n/u)
    .map((block) =>
      [...block.matchAll(/^data:[ ]?(.*)$/gmu)].map((match) => match[1]).join("\n"),
    )
    .filter((data) => data !== "");
}

/** Server-sent Messages events as Bedrock `chunk` frames, one per event. */
function sseToAwsEventStream(stream: string): Uint8Array {
  return Buffer.concat(
    sseData(stream).map((data) =>
      frame(
        { ":event-type": "chunk", ":content-type": "application/json", ":message-type": "event" },
        Buffer.from(JSON.stringify({ bytes: Buffer.from(data, "utf8").toString("base64") }), "utf8"),
      ),
    ),
  );
}

/**
 * The Messages events a Bedrock event stream carries, as server-sent events.
 * Anything but a well-formed `chunk` event (an exception, a protocol error,
 * an unknown event) throws, so a recording never keeps a stream it cannot
 * read back.
 */
function awsEventStreamToSse(bytes: Uint8Array): string {
  return decodeAwsEventStream(bytes)
    .map((message) => {
      if (
        awsEventStreamString(message, ":message-type") !== "event" ||
        awsEventStreamString(message, ":event-type") !== "chunk"
      )
        throw new Error("the event stream carries a message other than a chunk event");
      const payload = JSON.parse(Buffer.from(message.payload).toString("utf8")) as { bytes?: unknown };
      if (typeof payload.bytes !== "string") throw new Error("a chunk event carries no bytes");
      const data = Buffer.from(payload.bytes, "base64").toString("utf8");
      const type = (JSON.parse(data) as { type?: unknown }).type;
      if (typeof type !== "string") throw new Error("a chunk event's Messages event has no type");
      return `event: ${type}\ndata: ${data}\n\n`;
    })
    .join("");
}

// Converse carries JSON directly under its event name, unlike Invoke's
// base64-wrapped Messages events.
function converseToAwsEventStream(stream: string): Uint8Array {
  return Buffer.concat(
    Array.from(converseEvents(stream), ([event, payload]) =>
      frame(
        {
          ":message-type": "event",
          ":content-type": "application/json",
          ":event-type": event,
        },
        Buffer.from(JSON.stringify(payload), "utf8"),
      ),
    ),
  );
}
function awsEventStreamToConverse(bytes: Uint8Array): string {
  return decodeAwsEventStream(bytes)
    .map((message) => {
      const name = awsEventStreamString(message, ":event-type");
      if (!name || awsEventStreamString(message, ":message-type") !== "event")
        throw new Error("invalid Converse stream event");
      const data: unknown = JSON.parse(Buffer.from(message.payload).toString("utf8"));
      return "event: " + name + "\ndata: " + JSON.stringify(data) + "\n\n";
    })
    .join("");
}

export {
  AWS_EVENT_STREAM_CONTENT_TYPE,
  awsEventStreamToSse,
  sseToAwsEventStream,
  converseToAwsEventStream,
  awsEventStreamToConverse,
};
