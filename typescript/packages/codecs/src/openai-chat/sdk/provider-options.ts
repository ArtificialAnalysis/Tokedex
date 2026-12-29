import type { JsonObject, ProviderOptions, PromptCacheOptions, OpenAIProviderOptions, AnthropicProviderOptions, GoogleProviderOptions } from '@tokedex/core/ir';
import type { ChatRequest } from '@tokedex/core';

export function jsonObject(value: unknown, path: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${path}: expected an object`);
  }
  return value as JsonObject;
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function aliasedValue(
  value: Readonly<Record<string, unknown>>,
  canonicalKey: string,
  wireKey: string,
  path: string,
): unknown {
  if (
    canonicalKey !== wireKey &&
    hasOwn(value, canonicalKey) &&
    hasOwn(value, wireKey)
  ) {
    throw new TypeError(
      `${path}: cannot specify both ${canonicalKey} and ${wireKey}`,
    );
  }
  return hasOwn(value, canonicalKey) ? value[canonicalKey] : value[wireKey];
}

function nullableString(
  value: unknown,
  path: string,
): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== "string")
    throw new TypeError(`${path}: expected a string or null`);
  return value;
}

function nullableJsonObject(
  value: unknown,
  path: string,
): JsonObject | null | undefined {
  return value === undefined || value === null
    ? value
    : jsonObject(value, path);
}

function stringArray(
  value: unknown,
  path: string,
): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string")
  ) {
    throw new TypeError(`${path}: expected an array of strings`);
  }
  return value;
}

function jsonObjectArray(
  value: unknown,
  path: string,
): readonly JsonObject[] | null | undefined {
  if (value === undefined || value === null) return value;
  if (!Array.isArray(value))
    throw new TypeError(`${path}: expected an array or null`);
  return value.map((entry, index) => jsonObject(entry, `${path}[${index}]`));
}

function residualOptions(
  value: Readonly<Record<string, unknown>>,
  consumed: ReadonlySet<string>,
): JsonObject | undefined {
  const entries = Object.entries(value).filter(([key]) => !consumed.has(key));
  return entries.length === 0
    ? undefined
    : (Object.fromEntries(entries) as JsonObject);
}

interface CanonicalProviderMapping {
  readonly providerOptions?: ProviderOptions;
  readonly promptCache?: PromptCacheOptions;
}

export function canonicalProviderOptions(
  source: ChatRequest["providerOptions"],
): CanonicalProviderMapping {
  if (source === undefined) return {};
  const other: Record<string, JsonObject> = {};
  let openai: OpenAIProviderOptions | undefined;
  let anthropic: AnthropicProviderOptions | undefined;
  let google: GoogleProviderOptions | undefined;
  let promptCache: PromptCacheOptions | undefined;

  for (const [namespace, raw] of Object.entries(source)) {
    const value = jsonObject(raw, `$.providerOptions.${namespace}`);
    if (namespace === "openai") {
      const prediction = nullableJsonObject(
        value["prediction"],
        "$.providerOptions.openai.prediction",
      );
      const moderation = nullableJsonObject(
        value["moderation"],
        "$.providerOptions.openai.moderation",
      );
      const safetyIdentifier = nullableString(
        aliasedValue(
          value,
          "safetyIdentifier",
          "safety_identifier",
          "$.providerOptions.openai",
        ),
        "$.providerOptions.openai.safety_identifier",
      );
      if (
        prediction !== undefined ||
        moderation !== undefined ||
        safetyIdentifier !== undefined
      ) {
        openai = {
          ...(prediction !== undefined ? { prediction } : {}),
          ...(moderation !== undefined ? { moderation } : {}),
          ...(safetyIdentifier !== undefined ? { safetyIdentifier } : {}),
        };
      }
      const key = nullableString(
        aliasedValue(
          value,
          "promptCacheKey",
          "prompt_cache_key",
          "$.providerOptions.openai",
        ),
        "$.providerOptions.openai.prompt_cache_key",
      );
      const retention = nullableString(
        aliasedValue(
          value,
          "promptCacheRetention",
          "prompt_cache_retention",
          "$.providerOptions.openai",
        ),
        "$.providerOptions.openai.prompt_cache_retention",
      );
      const promptCacheOptionsValue = aliasedValue(
        value,
        "promptCacheOptions",
        "prompt_cache_options",
        "$.providerOptions.openai",
      );
      const promptCacheOptions =
        promptCacheOptionsValue === undefined
          ? undefined
          : jsonObject(
              promptCacheOptionsValue,
              "$.providerOptions.openai.prompt_cache_options",
            );
      const mode = nullableString(
        promptCacheOptions?.["mode"],
        "$.providerOptions.openai.prompt_cache_options.mode",
      );
      const ttl = nullableString(
        promptCacheOptions?.["ttl"],
        "$.providerOptions.openai.prompt_cache_options.ttl",
      );
      const promptCacheOptionsResidual =
        promptCacheOptions === undefined
          ? undefined
          : residualOptions(promptCacheOptions, new Set(["mode", "ttl"]));
      if (
        key !== undefined ||
        retention !== undefined ||
        mode !== undefined ||
        ttl !== undefined
      ) {
        promptCache = {
          ...(key !== undefined ? { key } : {}),
          ...(retention !== undefined ? { retention } : {}),
          ...(mode !== undefined ? { mode } : {}),
          ...(ttl !== undefined ? { ttl } : {}),
        };
      }
      const sourceResidual = residualOptions(
        value,
        new Set([
          "prediction",
          "moderation",
          "safetyIdentifier",
          "safety_identifier",
          "promptCacheKey",
          "prompt_cache_key",
          "promptCacheRetention",
          "prompt_cache_retention",
          "promptCacheOptions",
          "prompt_cache_options",
        ]),
      );
      if (
        sourceResidual !== undefined ||
        promptCacheOptionsResidual !== undefined
      ) {
        const promptCacheOptionsKey = hasOwn(value, "promptCacheOptions")
          ? "promptCacheOptions"
          : "prompt_cache_options";
        other[namespace] = {
          ...sourceResidual,
          ...(promptCacheOptionsResidual !== undefined
            ? { [promptCacheOptionsKey]: promptCacheOptionsResidual }
            : {}),
        };
      }
      continue;
    }
    if (namespace === "anthropic") {
      const betas = stringArray(
        value["betas"],
        "$.providerOptions.anthropic.betas",
      );
      const containerValue = value["container"];
      const container =
        containerValue === undefined ||
        containerValue === null ||
        typeof containerValue === "string"
          ? containerValue
          : jsonObject(containerValue, "$.providerOptions.anthropic.container");
      const outputConfig = nullableJsonObject(
        aliasedValue(
          value,
          "outputConfig",
          "output_config",
          "$.providerOptions.anthropic",
        ),
        "$.providerOptions.anthropic.output_config",
      );
      if (
        betas !== undefined ||
        container !== undefined ||
        outputConfig !== undefined
      ) {
        anthropic = {
          ...(betas !== undefined ? { betas } : {}),
          ...(container !== undefined ? { container } : {}),
          ...(outputConfig !== undefined ? { outputConfig } : {}),
        };
      }
      // Legacy Chat providerOptions have no request-scoped secret registry.
      // Keep mcpServers in the fail-closed residual lane rather than turning
      // cleartext authorization into canonical replayable state.
      const residual = residualOptions(
        value,
        new Set(["betas", "container", "outputConfig", "output_config"]),
      );
      if (residual !== undefined) other[namespace] = residual;
      continue;
    }
    if (namespace === "google") {
      const safetySettings = jsonObjectArray(
        value["safetySettings"],
        "$.providerOptions.google.safetySettings",
      );
      const cachedContent = nullableString(
        value["cachedContent"],
        "$.providerOptions.google.cachedContent",
      );
      if (safetySettings !== undefined || cachedContent !== undefined) {
        google = {
          ...(safetySettings !== undefined ? { safetySettings } : {}),
          ...(cachedContent !== undefined ? { cachedContent } : {}),
        };
      }
      const residual = residualOptions(
        value,
        new Set(["safetySettings", "cachedContent"]),
      );
      if (residual !== undefined) other[namespace] = residual;
      continue;
    }
    other[namespace] = value;
  }

  const providerOptions =
    openai !== undefined ||
    anthropic !== undefined ||
    google !== undefined ||
    Object.keys(other).length > 0
      ? {
          ...(openai !== undefined ? { openai } : {}),
          ...(anthropic !== undefined ? { anthropic } : {}),
          ...(google !== undefined ? { google } : {}),
          ...(Object.keys(other).length > 0 ? { other } : {}),
        }
      : undefined;
  return {
    ...(providerOptions !== undefined ? { providerOptions } : {}),
    ...(promptCache !== undefined ? { promptCache } : {}),
  };
}
