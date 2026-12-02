export class ClientReviewReportError extends Error {
  constructor() {
    super("client output format invalid");
    this.name = "ClientReviewReportError";
    this.code = "client-output-format-invalid";
  }
  code;
}
function invalid(): never {
  throw new ClientReviewReportError();
}
const validProfile = (profile: unknown) =>
  profile === "image" || profile === "text-tools";
export const CLIENT_REVIEW_FAILURE_CODES = Object.freeze([
  "client-output-format-invalid",
  "client-review-semantics-invalid",
  "client-native-evidence-invalid",
  "client-review-history-invalid",
  "client-review-tool-use-invalid",
]);

export function clientReviewReportInstruction(
  turn: number,
  profile: string = "image",
) {
  if (!validProfile(profile)) invalid();
  const image = profile === "image";
  return `Return only one JSON object, optionally in one json code fence, with these fields and no others: boundary {input: number, before: boolean, after: boolean, expected: boolean}${image ? ", imageMarker: string" : ""}${turn === 2 ? ", test {input: number, expected: boolean}" : ""}. Determine the boundary input and behavior from the diff${image ? " and expected-output image; report the marker visible in the image." : "."}${turn > 1 ? " Use your retained context only; do not call tools." : ""}`;
}
function body(text: unknown) {
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > 8192)
    invalid();
  const trimmed = text.trim();
  const fenced = /^```json\s*\n([\s\S]*?)\n```$/u.exec(trimmed);
  const capture = fenced?.[1];
  if (fenced !== null && capture === undefined) invalid();
  const source = capture === undefined ? trimmed : capture.trim();
  if (
    source.length === 0 ||
    (fenced === null && (!source.startsWith("{") || !source.endsWith("}")))
  )
    invalid();
  return source;
}
function keyCounts(source: string, turn: number, profile: string) {
  const counts: Map<string, number> = new Map();
  for (const match of source.matchAll(/"((?:\\.|[^"\\])*)"\s*:/gu)) {
    let key;
    try {
      key = JSON.parse(`"${match[1]}"`) as unknown;
    } catch {
      invalid();
    }
    if (typeof key !== "string") invalid();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const expected: Record<string, number> =
    turn === 2
      ? {
          boundary: 1,
          input: 2,
          before: 1,
          after: 1,
          expected: 2,
          ...(profile === "image" ? { imageMarker: 1 } : {}),
          test: 1,
        }
      : {
          boundary: 1,
          input: 1,
          before: 1,
          after: 1,
          expected: 1,
          ...(profile === "image" ? { imageMarker: 1 } : {}),
        };
  if (
    counts.size !== Object.keys(expected).length ||
    [...counts].some(([key, count]) => expected[key] !== count)
  )
    invalid();
}
function exact(
  value: unknown,
  keys: string[],
): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}
export type Boundary = {
  input: number;
  before: boolean;
  after: boolean;
  expected: boolean;
};
function boundary(value: unknown): value is Boundary {
  return (
    exact(value, ["input", "before", "after", "expected"]) &&
    typeof value.input === "number" &&
    Number.isFinite(value.input) &&
    typeof value.before === "boolean" &&
    typeof value.after === "boolean" &&
    typeof value.expected === "boolean"
  );
}
export function parseClientReviewReport(
  text: unknown,
  turn: unknown,
  profile: string = "image",
) {
  if ((turn !== 1 && turn !== 2 && turn !== 3) || !validProfile(profile))
    invalid();
  const source = body(text);
  keyCounts(source, turn, profile);
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    invalid();
  }
  const keys =
    turn === 2
      ? ["boundary", ...(profile === "image" ? ["imageMarker"] : []), "test"]
      : ["boundary", ...(profile === "image" ? ["imageMarker"] : [])];
  if (
    !exact(value, keys) ||
    !boundary(value.boundary) ||
    (profile === "image" && typeof value.imageMarker !== "string") ||
    (turn === 2 &&
      (!exact(value.test, ["input", "expected"]) ||
        typeof value.test.input !== "number" ||
        !Number.isFinite(value.test.input) ||
        typeof value.test.expected !== "boolean"))
  )
    invalid();
  // Construct the public report only from fields narrowed at the JSON boundary.
  const test =
    exact(value.test, ["input", "expected"]) &&
    typeof value.test.input === "number" &&
    typeof value.test.expected === "boolean"
      ? { input: value.test.input, expected: value.test.expected }
      : undefined;
  return Object.freeze({
    boundary: value.boundary,
    ...(typeof value.imageMarker === "string"
      ? { imageMarker: value.imageMarker }
      : {}),
    ...(test === undefined ? {} : { test }),
  });
}
