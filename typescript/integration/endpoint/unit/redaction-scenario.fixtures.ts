// The shipped deployment "a served catalogue's deployment id survives
// redaction only as a whole value" names exactly: its expected redactions
// ("[redacted].6--default") depend on this id's shape, so it is pinned, and
// pinned-models.test.ts fails by name if a refresh drops it.
export const REDACTION_WHOLE_VALUE_DEPLOYMENT =
  "xai-chat-completions--grok-4.6--default";
