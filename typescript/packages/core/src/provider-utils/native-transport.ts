/** URL paths a provider's native endpoint uses, appended to a base URL. */
export interface NativeTransport {
  /** Path prefix placed after the base URL. */
  readonly basePath: string;
  /** Path for a non-streaming request; `{model}` is replaced by the model segments. */
  readonly requestPath: string;
  /** Path for a streaming request; the request path is used when absent. */
  readonly streamPath?: string | undefined;
  /**
   * A Messages host that takes the model only in the path and the API version
   * in the body as `anthropic_version`, never in an `anthropic-version` header.
   */
  readonly messagesEnvelope?: MessagesEnvelope | undefined;
}

/** How a Messages body is wrapped for a host that addresses the model by path. */
export interface MessagesEnvelope {
  /** The model is carried by the path's `{model}` alone and removed from the body. */
  readonly model: 'path';
  /** Sent as the body's `anthropic_version`. */
  readonly anthropicVersion: string;
  /**
   * `path`: the stream path alone chooses streaming and the body carries no
   * `stream` (Bedrock InvokeModel). Absent: the body keeps it.
   */
  readonly stream?: 'path' | undefined;
  /** `body`: betas are the body's `anthropic_beta` list, never an `anthropic-beta` header. Absent: the header. */
  readonly betas?: 'body' | undefined;
  /** `aws-event-stream`: each streamed Messages event arrives in an AWS event-stream `chunk`. Absent: server-sent events. */
  readonly streamFraming?: 'aws-event-stream' | undefined;
  /**
   * `anthropic-beta` values the host answers with a 400. A request carrying one
   * is unsupported on this host, so a Group routes it to another member and a
   * request pinned here is refused before it is sent. Absent: none.
   */
  readonly refusedBetas?: readonly string[] | undefined;
}

/** Paths are reviewed authority; only model segment values are substituted. */
export function nativeRequestUrl(base: string, transport: NativeTransport, modelSegments: readonly string[], streaming = false): string {
  const path = streaming ? transport.streamPath ?? transport.requestPath : transport.requestPath;
  return `${base.replace(/\/+$/u, '')}${transport.basePath}${path.replace('{model}', modelSegments.map(encodeURIComponent).join('/'))}`;
}
