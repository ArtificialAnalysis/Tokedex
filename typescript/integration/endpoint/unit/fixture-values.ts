import assert from "node:assert/strict";

/** A fixture lookup must exist before its shape can be asserted.
 * */
export function fixtureValue<T>(value: T | undefined | null): T {
  assert.ok(
    value !== undefined && value !== null,
    "required fixture value is absent",
  );
  return value;
}
