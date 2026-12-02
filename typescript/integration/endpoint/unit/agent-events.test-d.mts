import type { ClientEventUsage } from "../scenarios/agent-events.ts";

const usage: ClientEventUsage = {
  input_tokens: 12,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: 4,
};

void usage;

const malformedUsage: ClientEventUsage = {
  // @ts-expect-error Native usage counters are numbers, not strings.
  input_tokens: "12",
};

void malformedUsage;
