import assert from "node:assert/strict";
import { test } from "vitest";
import {
  ClientReviewReportError,
  parseClientReviewReport,
} from "../clients/compiled-client-review-report.ts";
const one =
  '{"boundary":{"input":1,"before":true,"after":false,"expected":true},"imageMarker":"x"}';
const two =
  '{"boundary":{"input":1,"before":true,"after":false,"expected":true},"imageMarker":"x","test":{"input":2,"expected":false}}';
const bad = (value: unknown, turn: unknown = 1) =>
  assert.throws(
    () => parseClientReviewReport(value, turn),
    (error) =>
      error instanceof ClientReviewReportError &&
      error.code === "client-output-format-invalid",
  );
test("accepts exact reports for all three turns and one json fence", () => {
  assert.equal(parseClientReviewReport(one, 1).imageMarker, "x");
  assert.equal(
    parseClientReviewReport(`\n\`\`\`json\n${two}\n\`\`\`\n`, 2).test?.expected,
    false,
  );
  assert.equal(parseClientReviewReport(one, 3).imageMarker, "x");
});
test("rejects framing, size, schema and types", () => {
  bad(`${one} prose`);
  bad(`\`\`\`\n${one}\n\`\`\``);
  bad('{"boundary":{}}');
  bad(
    '{"boundary":{"input":"1","before":true,"after":false,"expected":true},"imageMarker":"x"}',
  );
  bad("x".repeat(8193));
});
test("rejects duplicate including escaped and conflicting keys", () => {
  bad(
    '{"boundary":{"input":1,"\\u0069nput":2,"before":true,"after":false,"expected":true},"imageMarker":"x"}',
  );
  bad(
    `{"boundary":{"input":1,"before":true,"after":false,"expected":true},"imageMarker":"x","imageMarker":"y"}`,
  );
});
