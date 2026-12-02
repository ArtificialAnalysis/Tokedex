import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { isRecord } from "./json.js";

/**
 * Checked-in fixtures live under one directory per provider boundary:
 * <root>/<provider>/<wire>/<key>.json. New provider wires add directories,
 * never schema changes.
 */
const FIXTURE_SCHEMA = "aa-router.endpoint-mock/v2";

/** One fixture file: recorded responses keyed by provider model id. */
interface Fixture {
  schema: string;
  provider: string;
  wire: string;
  key: string;
  matched_by?: string;
  responses: Record<string, RecordedResponse>;
}

interface RecordedResponse {
  status: number;
  body: unknown;
  /**
   * OpenAI Responses only: the `include` the recorded request carried, or
   * null when it carried none. Absent from recordings made before it was
   * kept.
   */
  request_include?: readonly string[] | null;
}

interface ServedResponse {
  status: number;
  body: unknown;
  /** The recorded model that stood in when the requested model has no recording. */
  fallbackFrom?: string;
  /** Why this recording cannot answer the request as the provider would. */
  mismatch?: string;
}

interface FixtureTuple {
  provider: string;
  wire: string;
  key: string;
}

/**
 * JSON with recursively sorted object keys so regenerated fixtures produce
 * stable, reviewable diffs regardless of provider field ordering.
 */
function canonicalStringify(value: unknown): string {
  const sorted = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(sorted);
    if (isRecord(input)) {
      return Object.fromEntries(
        Object.keys(input)
          .sort()
          .map((key) => [key, sorted(input[key])]),
      );
    }
    return input;
  };
  return `${JSON.stringify(sorted(value), null, 2)}\n`;
}

/**
 * Refuse to persist content matching any of the given secret patterns.
 * Consumers compose this with their own base sanitizer; the scan fails
 * closed on the first match.
 */
function assertNoSecretPatterns(
  serialized: string,
  patterns: readonly RegExp[],
): void {
  for (const pattern of patterns) {
    if (pattern.test(serialized)) {
      throw new Error(
        `mock fixture content matches the secret pattern ${pattern}`,
      );
    }
  }
}

const THINKING_VARIANT_SUFFIX = "+thinking";

/**
 * The response key for a model's recording made with thinking turned on.
 * The same model answers differently when it thinks (Anthropic signs each
 * thinking block), so that recording sits beside the plain one.
 */
function thinkingVariantKey(model: string): string {
  return `${model}${THINKING_VARIANT_SUFFIX}`;
}

/** The models a fixture holds recordings for; a thinking variant is not one. */
function recordedModels(fixture: Pick<Fixture, "responses">): string[] {
  return Object.keys(fixture.responses)
    .filter((key) => !key.endsWith(THINKING_VARIANT_SUFFIX))
    .sort();
}

/** The store key (and relative path stem) for one fixture coordinate. */
function fixtureId({ provider, wire, key }: FixtureTuple): string {
  return `${provider}/${wire}/${key}`;
}

function fixturePath(tuple: FixtureTuple, root: string): string {
  return join(root, tuple.provider, tuple.wire, `${tuple.key}.json`);
}

async function loadFixture(
  tuple: FixtureTuple,
  root: string,
): Promise<Fixture | undefined> {
  const path = fixturePath(tuple, root);
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
  const fixture: unknown = JSON.parse(raw);
  // JSON.parse("null") is null, so guard the shape before reading .schema.
  const schema = isRecord(fixture) ? fixture.schema : undefined;
  if (!isRecord(fixture) || schema !== FIXTURE_SCHEMA) {
    throw new Error(
      `${path} carries schema ${String(schema)}; expected ${FIXTURE_SCHEMA}`,
    );
  }
  return fixture as unknown as Fixture;
}

/**
 * Load every present fixture for the requested coordinates, keyed by
 * `provider/wire/key`. Absent fixtures are simply missing from the store;
 * callers decide whether a gap is fatal.
 */
async function loadFixtureStore(
  tuples: readonly FixtureTuple[],
  root: string,
): Promise<Record<string, Fixture>> {
  const store: Record<string, Fixture> = {};
  for (const tuple of tuples) {
    const fixture = await loadFixture(tuple, root);
    if (fixture !== undefined) store[fixtureId(tuple)] = fixture;
  }
  return store;
}

export {
  FIXTURE_SCHEMA,
  assertNoSecretPatterns,
  canonicalStringify,
  fixtureId,
  fixturePath,
  loadFixture,
  loadFixtureStore,
  recordedModels,
  thinkingVariantKey,
};
export type { Fixture, FixtureTuple, RecordedResponse, ServedResponse };
