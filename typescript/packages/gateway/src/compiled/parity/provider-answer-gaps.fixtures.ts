// The gaps parity-provider-answers.reference.test.ts finds today, each by kind
// of answer, with the client APIs and provider protocols that have it. A gap
// that is not here fails: fix it rather than add it. A row whose gap is gone
// fails too: remove it.

export type AnswerGap = 'notServed' | 'notTold' | 'wrongBlame' | 'streamDiffers' | 'notTakenBack';

export const KNOWN_ANSWER_GAPS: Readonly<Record<AnswerGap, Readonly<Record<string, string>>>> = {
  /** The answer still says everything, but the caller gets an error. */
  notServed: {},
  /** The answer lost something the provider said, and the report does not say so. */
  notTold: {},
  /** The provider's failure reads as the caller's mistake or the gateway's. */
  wrongBlame: {},
  /** Buffered and streamed, the same answer ends differently. */
  streamDiffers: {},
  /** A tool call the caller sends back, written this way, is refused. */
  notTakenBack: {},
};

/** What stays as it is by decision, and why. None of it is a gap to fix. */
export const ANSWER_DECISIONS: Readonly<Record<string, string>> = {
  'members nobody has named, around what the model said':
    'Left out without a note. 1,178 of the 1,549 recorded Chat answers hold such a member, such as a cost or a timing, and none of them held content. A note on nearly every answer would hide the losses that matter.',
  "an undescribed answer from Claude's own fallback":
    'Refused, not served with a report. When Claude itself retries with another model, the answer decides what the caller pays for each attempt, so all of it is checked against the documented form.',
  'a code run':
    "Python and Rust refuse Gemini's code execution tool before they call Gemini, so they never get its answer or send it back. The gateway serves both.",
};

/** Answers a Python or Rust caller never gets, because its SDK refuses to ask for them. Each is a decision above. */
export const SDK_NEVER_ASKS: Readonly<Record<string, readonly ('python' | 'rust')[]>> = {
  'a code run': ['python', 'rust'],
  'a code run, sent back': ['python', 'rust'],
};

/** Answers the Python and Rust SDKs give the caller differently, by kind. */
export const SDK_ANSWER_GAPS: Readonly<Record<'python' | 'rust', Readonly<Record<string, string>>>> = {
  python: {},
  rust: {},
};
