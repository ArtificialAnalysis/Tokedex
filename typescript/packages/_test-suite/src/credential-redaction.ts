// The cross-language credential-redaction vector table.
//
// A rotating or side-effecting key resolver must be consulted exactly once per
// request; the credential sent on the wire is the value the error path must
// redact. Every language pins that behavior with its own rotating-resolver
// harness — this table is the SHARED DATA those harnesses consume (exported to
// `conformance/vectors/credential-redaction.json`), so the wire fixtures and
// the expected safe message cannot drift between ports.
//
// `expectedMessage` is asserted byte-exactly against the error object's
// message. `messagePolicy` makes the safety property explicit: a provider
// either keeps reviewed upstream prose with exact-value redaction, or drops
// that prose entirely and emits an authored fixed-safe message.

/** Closed safety contract for an HTTP error's public message. */
export type CredentialRedactionMessagePolicy =
  | 'redacted-provider-prose'
  | 'fixed-safe-message';

export interface CredentialRedactionVector {
  /** Conformance provider key (`conformance/vectors/<key>/`). */
  readonly provider: string;
  /** Auth header the provider transmits, lower-case. */
  readonly authHeader: string;
  /** Prefix on the wire value (`"Bearer "` on the OpenAI wire, else empty). */
  readonly valuePrefix: string;
  /** Key the rotating resolver hands out first — the one transmitted. */
  readonly firstKey: string;
  /** Key a second resolution would select — must never reach the wire. */
  readonly secondKey: string;
  /** GUARD SHAPE 2 non-secret token used by the selected message policy. */
  readonly bystander: string;
  /** Upstream 401 message template; `{key}` and `{bystander}` placeholders. */
  readonly echoMessage: string;
  /** How the exact expected message safely handles upstream prose. */
  readonly messagePolicy: CredentialRedactionMessagePolicy;
  /** The exact safe message the error object must carry. */
  readonly expectedMessage: string;
}

const BYSTANDER = 'req_01HZY9ABCDEF';

export const CREDENTIAL_REDACTION_VECTORS: ReadonlyArray<CredentialRedactionVector> = [
  {
    provider: 'openai',
    authHeader: 'authorization',
    valuePrefix: 'Bearer ',
    firstKey: 'sk-first-secret',
    secondKey: 'sk-second-secret',
    bystander: BYSTANDER,
    echoMessage: 'Incorrect API key provided: {key}. Request {bystander}.',
    messagePolicy: 'redacted-provider-prose',
    expectedMessage: `Incorrect API key provided: [redacted]. Request ${BYSTANDER}.`,
  },
  {
    provider: 'anthropic',
    authHeader: 'x-api-key',
    valuePrefix: '',
    firstKey: 'sk-ant-first-secret',
    secondKey: 'sk-ant-second-secret',
    bystander: BYSTANDER,
    echoMessage: 'invalid x-api-key: {key}. Request {bystander}.',
    messagePolicy: 'redacted-provider-prose',
    expectedMessage: `invalid x-api-key: [redacted]. Request ${BYSTANDER}.`,
  },
  {
    provider: 'google',
    authHeader: 'x-goog-api-key',
    valuePrefix: '',
    firstKey: 'AIza-first-secret',
    secondKey: 'AIza-second-secret',
    bystander: BYSTANDER,
    echoMessage: 'API key not valid: {key}. Request {bystander}.',
    messagePolicy: 'fixed-safe-message',
    expectedMessage: 'google: provider request failed',
  },
  {
    provider: 'local-llm',
    authHeader: 'authorization',
    valuePrefix: 'Bearer ',
    firstKey: 'compat-first-secret',
    secondKey: 'compat-second-secret',
    bystander: BYSTANDER,
    echoMessage: 'Incorrect API key provided: {key}. Request {bystander}.',
    messagePolicy: 'redacted-provider-prose',
    expectedMessage: `Incorrect API key provided: [redacted]. Request ${BYSTANDER}.`,
  },
];

/** Look up one provider's row; throws on an unknown key. */
export function credentialRedactionVector(provider: string): CredentialRedactionVector {
  const row = CREDENTIAL_REDACTION_VECTORS.find((v) => v.provider === provider);
  if (row === undefined) throw new Error(`no credential-redaction vector for provider "${provider}"`);
  return row;
}

/** Realize the upstream echo message for the key the mock actually received. */
export function renderEchoMessage(vector: CredentialRedactionVector, key: string): string {
  return vector.echoMessage.replaceAll('{key}', key).replaceAll('{bystander}', vector.bystander);
}
