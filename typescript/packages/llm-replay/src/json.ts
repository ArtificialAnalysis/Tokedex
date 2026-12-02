/** A parsed-JSON object: string keys, values of unknown JSON shape. */
type JsonRecord = { [key: string]: unknown };

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export { asArray, isRecord };
export type { JsonRecord };
