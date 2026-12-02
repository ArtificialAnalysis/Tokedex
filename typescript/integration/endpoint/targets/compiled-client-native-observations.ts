import { createHash } from "node:crypto";
import { decodeCompiledGoogleGenerateContentRequest } from "../../../packages/codecs/dist/google/index.js";
import {
  decodeRequest,
  decodeChatSdkRequest,
} from "../../../packages/codecs/dist/openai-chat/index.js";
import type { ToolDefinition } from "@tokedex/core/ir";

export type ImageFact = {
  bytes: number;
  mime: "image/png" | "image/jpeg";
  sha256: string;
};
export type ImagePart = {
  source?: {
    type?: string;
    mediaType?: string | undefined;
    data?: string | undefined;
  };
  text?: string;
};
export type Call = {
  callId: string;
  name: string;
  arguments: string;
  type: "function_call";
};
export type Result = {
  callId: string;
  output: unknown;
  type: "function_call_output";
  extensions?: {
    "google.gemini"?: { functionResponse?: { result?: unknown } };
  };
};
export type Item = {
  type: string;
  role?: string;
  callId?: string;
  content?: string | ImagePart[];
};
export type ProjectedFacts = {
  calls: Call[];
  results: Result[];
  images: ImageFact[];
  resultImages: Map<string, ImageFact>;
  tools: readonly ToolDefinition[];
  items: Item[];
};
export type ProjectionOptions = {
  providerDialectId: string;
  model?: string | undefined;
  stream?: boolean | undefined;
};

function imageFact(part: ImagePart) {
  const source = part?.source;
  if (
    source?.type !== "base64" ||
    (source.mediaType !== "image/png" && source.mediaType !== "image/jpeg") ||
    typeof source.data !== "string"
  )
    return undefined;
  const bytes = Buffer.from(source.data, "base64");
  return Object.freeze({
    bytes: bytes.length,
    mime: source.mediaType,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
}

function googleObservationInput(body: {
  contents?: {
    role?: string;
    parts?: {
      functionCall?: { id?: string; name?: string };
      functionResponse?: { id?: string; name?: string };
      inlineData?: { mimeType?: string; data?: string };
    }[];
  }[];
}) {
  // Native Google results may name the single pending call without repeating
  // its id (the existing provider encoder uses this form). Resolve that native
  // association only in a private decoding copy; forwarded bytes stay intact.
  const copy = structuredClone(body);
  const pending = new Map();
  for (const content of copy.contents ?? []) {
    for (const part of content.parts ?? []) {
      const call = part.functionCall;
      if (call !== undefined && typeof call.id === "string")
        pending.set(call.id, call.name);
      const result = part.functionResponse;
      if (result === undefined) continue;
      if (result.id === undefined) {
        const matches = [...pending].filter(([, name]) => name === result.name);
        const [match] = matches;
        if (matches.length !== 1 || match === undefined)
          throw new Error("ambiguous Google fixture tool result");
        result.id = match[0];
      }
      if (pending.get(result.id) !== result.name)
        throw new Error("unlinked Google fixture tool result");
      pending.delete(result.id);
    }
  }
  return copy;
}

/** Native codecs own decoding. These facts are private fixture state, never a receipt payload. */
export function projectedNativeFacts(
  body: Record<string, unknown>,
  { providerDialectId, model, stream }: ProjectionOptions,
): ProjectedFacts {
  const google = providerDialectId === "google.generate-content";
  if (!google && providerDialectId !== "openai.chat-completions")
    throw new Error("unreviewed projected provider dialect");
  // No cross-native cache equivalence is installed. Do not let a codec's
  // accepted provider-parameter lane turn a present carrier into absence.
  if (
    [
      "prompt_cache_key",
      "prompt_cache_retention",
      "prompt_cache_options",
      "cachedContent",
    ].some((key) => Object.hasOwn(body, key))
  )
    throw new Error("unreviewed projected native cache carrier");
  const observationBody = google
    ? googleObservationInput(
        body as Parameters<typeof googleObservationInput>[0],
      )
    : body;
  const request = google
    ? decodeCompiledGoogleGenerateContentRequest(
        observationBody,
        { publicModelId: model ?? "", stream: stream ?? false },
        "google.generate-content.request.v2",
      )
    : decodeChatSdkRequest(decodeRequest(body).request);
  const items = Array.isArray(request.input) ? request.input : [];
  const calls = items.filter((item) => item.type === "function_call");
  const results = items
    .filter((item) => item.type === "function_call_output")
    .map((item) => ({
      ...item,
      output: google
        ? item.extensions?.["google.gemini"]?.functionResponse?.result
        : item.output,
    }));
  const images = items
    .flatMap((item) => (Array.isArray(item.content) ? item.content : []))
    .map(imageFact)
    .filter((image) => image !== undefined);
  // The Google encoder places binary tool output immediately after its
  // functionResponse in the same user content. Require that exact adjacency;
  // an unrelated image elsewhere must not satisfy Read(image) linkage.
  const resultImages = new Map();
  if (google) {
    for (const content of (
      observationBody as Parameters<typeof googleObservationInput>[0]
    ).contents ?? []) {
      if (content.role !== "user") continue;
      let resultId;
      for (const part of content.parts ?? []) {
        if (part.functionResponse !== undefined) {
          const value = part.functionResponse;
          resultId = value.id;
        } else if (part.inlineData !== undefined && resultId !== undefined) {
          const image = imageFact({
            source: {
              type: "base64",
              mediaType: part.inlineData.mimeType,
              data: part.inlineData.data,
            },
          });
          if (image !== undefined) resultImages.set(resultId, image);
        } else resultId = undefined;
      }
    }
  }
  return {
    calls,
    results,
    images,
    resultImages,
    tools: request.tools ?? [],
    items,
  };
}

export function projectedReadHasResult(
  facts: ProjectedFacts,
  path: string,
  id: string,
  expectedDigest: string | undefined = undefined,
  digestText: (value: unknown) => string | undefined = () => undefined,
) {
  const calls = facts.calls.filter(
    (call) =>
      call.callId === id &&
      call.name === "Read" &&
      call.arguments === JSON.stringify({ file_path: path }),
  );
  const results = facts.results.filter((result) => result.callId === id);
  const [call] = calls;
  const [result] = results;
  return (
    calls.length === 1 &&
    results.length === 1 &&
    call !== undefined &&
    result !== undefined &&
    facts.items.indexOf(call) <
      facts.items.findIndex(
        (item) => item.type === "function_call_output" && item.callId === id,
      ) &&
    (expectedDigest === undefined ||
      digestText(result.output) === expectedDigest)
  );
}

export function closedProjectedObservation(
  facts: ProjectedFacts,
  {
    imagePath,
    imageToolId,
    initialUserMarker,
  }: {
    imagePath?: string | undefined;
    imageToolId: string;
    initialUserMarker: string;
  },
) {
  const priorUser = facts.items.some(
    (item) =>
      item.type === "message" &&
      item.role === "user" &&
      (typeof item.content === "string"
        ? item.content
        : (item.content ?? []).map((part) => part.text ?? "").join("\n")
      ).includes(initialUserMarker),
  );
  const linkedImage = facts.resultImages.get(imageToolId);
  return {
    continuation:
      imagePath !== undefined &&
      priorUser &&
      projectedReadHasResult(facts, imagePath, imageToolId),
    image: linkedImage ?? facts.images[0],
    imageFromLinkedToolResult: linkedImage !== undefined,
    toolCallIds: facts.calls.map((call) => call.callId),
    toolResultIds: facts.results.map((result) => result.callId),
  };
}
