/** Decode native Batch JSON without rounding integer tokens outside the safe number range. */
export function parseBatchJson(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && context?.source !== undefined
      && /^-?\d+$/u.test(context.source) ? BigInt(context.source) : value) as unknown;
}

/** Serialize bigint item fields and native results as ordinary JSON numbers. */
export function stringifyBatchJson(value: unknown): string {
  return JSON.stringify(value, (_key, field: unknown) => typeof field === 'bigint'
    ? (JSON as JSON & { rawJSON(text: string): unknown }).rawJSON(field.toString()) : field);
}
