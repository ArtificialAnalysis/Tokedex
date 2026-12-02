import type { ProxyRecord } from "../mock/types.ts";

const recordedExchange: ProxyRecord = {
  response_status: 200,
  request_model: "fixture-model",
  scenario: "one-shot",
  request_body: { model: "fixture-model" },
  response_body: {
    output: [{ content: [{ type: "output_text", text: "fixture" }] }],
  },
};
void recordedExchange;

const invalidStatus: ProxyRecord = {
  ...recordedExchange,
  // @ts-expect-error The recorder provides a numeric HTTP status.
  response_status: "200",
};
const invalidBody: ProxyRecord = {
  ...recordedExchange,
  // @ts-expect-error Output items contain content blocks, not a scalar string.
  response_body: { output: [{ content: "fixture" }] },
};
void invalidStatus;
void invalidBody;
