// The gaps parity-request-fields.reference.test.ts finds today, each by client
// API, field and value, with the provider protocols (and the policy, when only
// one has it). A gap that is not here fails: fix it rather than add it. A row
// whose gap is gone fails too: remove it. DECIDED holds what is meant to stay.

export type Gap = 'ignored' | 'refusedDefault' | 'reportedDefault' | 'unlikeInput' | 'unlikeCount';

export const KNOWN_GAPS: Readonly<Record<Gap, Readonly<Record<string, string>>>> = {
  /** Served, though the provider never sees the value and the report says nothing. */
  ignored: {},
  /** Refused, though the value asks for nothing and the same request without it is served. */
  refusedDefault: {},
  /** Reported as changed, though the value asks for nothing. */
  reportedDefault: {},
  /** Conversation items that `instructions` refuses, or reports differently, but `input` does not. */
  unlikeInput: {},
  /** Counted, refused or reported differently from the request the count is for. */
  unlikeCount: {},
};

const FOREIGN_REASONING = 'Under best effort `input` leaves out reasoning only another provider can read, and says so. Reasoning in `instructions` is part of what the caller asks the model to follow, so it is refused instead.';
/**
 * What the same rules find that stays as it is, with the reason. These are
 * decisions, not work to do: change one only with a decision to match.
 */
export const DECIDED: Readonly<Partial<Record<Gap, Readonly<Record<string, { readonly where: string; readonly why: string }>>>>> = {
  ignored: {
    'openai.responses tools[0].strict in tools=[{"type":"function","name":"lookup","parameters":{"type":"object","properties":{"key":{"type":"string"}},"required":["key"],"additionalProperties":false},"strict":false}]': {
      where: 'google under strict, bedrock.converse under strict, cohere.chat under strict',
      why: 'These APIs hold a call to its schema only when asked to, so a request that asks for nothing gets what `false` asks for.',
    },
  },
  unlikeInput: {
    'openai.responses instructions with reasoning Claude signed': {
      where: 'chat under best_effort, responses under best_effort, google under best_effort, bedrock.converse under best_effort, cohere.chat under best_effort',
      why: FOREIGN_REASONING,
    },
    'openai.responses instructions with reasoning OpenAI encrypted': {
      where: 'chat under best_effort, messages under best_effort, fallback under best_effort, google under best_effort, bedrock.converse under best_effort, cohere.chat under best_effort',
      why: FOREIGN_REASONING,
    },
  },
};

/** Requests an embedded SDK does not treat as the gateway does, by client API and fields, with the provider protocols. */
export const SDK_GAPS: Readonly<Record<'typescript' | 'python' | 'rust', Readonly<Record<string, string>>>> = {
  typescript: {},
  python: {},
  rust: {},
};
