import { type JsonObject, type JsonValue, type ProviderProfile, type Usage, normalizeProviderUsage } from '@tokedex/core/ir';
import { json } from './json-value.js';
import { finite } from '../../shared/wire.js';

export function modality(mimeType: string): "image" | "audio" | "video" | "file" {
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("audio/")) return "audio";
  if (mimeType.startsWith("video/")) return "video";
  return "file";
}

const GEMINI_USAGE_FIELDS = [
  "promptTokenCount", "toolUsePromptTokenCount", "cachedContentTokenCount",
  "candidatesTokenCount", "thoughtsTokenCount", "totalTokenCount",
  "cacheTokensDetails", "candidatesTokensDetails", "promptTokensDetails",
  "toolUsePromptTokensDetails", "trafficType", "serviceTier",
] as const;

function nativeUsageMetadata(raw: unknown, path: string): JsonObject | undefined {
  // Null and empty both say that Gemini counted nothing here, as leaving the member out does.
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw))
    throw new TypeError(`${path} must be an object when present`);
  const value = raw as Record<string, unknown>;
  const snapshot: Record<string, JsonValue> = {};
  for (const key of GEMINI_USAGE_FIELDS) {
    const field = value[key];
    if (field === undefined) continue;
    if (key.endsWith("Count")) {
      if (typeof field !== "number" || !Number.isInteger(field) || field < 0) throw new TypeError(`${path}.${key} must be a non-negative integer`);
    } else if (key === "trafficType" || key === "serviceTier") {
      if (typeof field !== "string" || field === "") throw new TypeError(`${path}.${key} must be a non-empty string`);
    } else if (!Array.isArray(field)) {
      throw new TypeError(`${path}.${key} must be an array`);
    }
    snapshot[key] = json(field, `${path}.${key}`);
  }
  return Object.keys(snapshot).length === 0 ? undefined : snapshot;
}

export function usage(raw: unknown, profile: ProviderProfile): { readonly canonical?: Usage; readonly native: JsonObject } | undefined {
  const native = nativeUsageMetadata(raw, "$.usageMetadata");
  if (native === undefined) return undefined;
  const prompt = finite(native["promptTokenCount"]);
  const toolUse = finite(native["toolUsePromptTokenCount"]);
  const candidates = finite(native["candidatesTokenCount"]);
  const thoughts = finite(native["thoughtsTokenCount"]);
  const total = finite(native["totalTokenCount"]);
  let inputTokens = prompt === undefined ? undefined : prompt + (toolUse ?? 0);
  let outputTokens = candidates === undefined ? undefined : candidates + (thoughts ?? 0);
  if (total !== undefined) {
    const knownSubset = (prompt ?? 0) + (toolUse ?? 0) + (candidates ?? 0) + (thoughts ?? 0);
    if (total < knownSubset)
      throw new TypeError("$.usageMetadata.totalTokenCount is below known Gemini token counts");
    if (inputTokens !== undefined && outputTokens !== undefined) {
      if (total !== inputTokens + outputTokens)
        throw new TypeError("$.usageMetadata.totalTokenCount is inconsistent with known Gemini token counts");
    } else if (inputTokens !== undefined) {
      outputTokens = total - inputTokens;
    } else if (outputTokens !== undefined) {
      inputTokens = total - outputTokens;
    } else if (total === (toolUse ?? 0) + (thoughts ?? 0)) {
      inputTokens = toolUse ?? 0;
      outputTokens = thoughts ?? 0;
    }
    if ((inputTokens !== undefined && inputTokens < 0) || (outputTokens !== undefined && outputTokens < 0))
      throw new TypeError("$.usageMetadata.totalTokenCount is below known Gemini token counts");
  }
  if (inputTokens === undefined || outputTokens === undefined) return { native };
  const canonical = normalizeProviderUsage(
    {
      inputTokens, outputTokens: outputTokens - (thoughts ?? 0),
      ...(total === undefined ? {} : { totalTokens: total }),
      cachedTokens: finite(native["cachedContentTokenCount"]), toolUseTokens: finite(native["toolUsePromptTokenCount"]),
      reasoningTokens: finite(native["thoughtsTokenCount"]),
    },
    profile,
  );
  return { canonical, native };
}
