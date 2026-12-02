// Capability-driven provider contract suite.
//
// `runProviderContract(fixtures)` is the single entry point providers
// should use — it inspects capabilities and dispatches into the
// matching suites, throwing at setup if a declared capability lacks
// its required fixtures.
//
// The per-capability runners (`runBaseContract`, `runVisionContract`,
// etc.) are kept exported for advanced callers (e.g. running just one
// suite against a stub provider during a deeper debugging session).

export { runProviderContract } from './run-provider-contract.js';
export {
  CREDENTIAL_REDACTION_VECTORS,
  credentialRedactionVector,
  renderEchoMessage,
  type CredentialRedactionVector,
} from './credential-redaction.js';
export { assertHeaderSnapshotScrubbed, assertScrubbedUpstream, type UpstreamErrorBodyExpectation } from './upstream-error-body.js';

export { runBaseContract } from './run-base-contract.js';
export { runVisionContract } from './run-vision-contract.js';
export { runStreamingContract } from './run-streaming-contract.js';
export { runToolStreamingContract } from './run-tool-streaming-contract.js';
export { runStructuredOutputContract } from './run-structured-output-contract.js';
export { runMultipleSystemMessagesContract } from './run-multiple-system-messages-contract.js';
export { runParallelToolCallsContract } from './run-parallel-tool-calls-contract.js';
export { runReasoningContract } from './run-reasoning-contract.js';
export { runCacheControlContract } from './run-cache-control-contract.js';
export { runToolResultImagesContract } from './run-tool-result-images-contract.js';
export { runToolCallSignatureContract } from './run-tool-call-signature-contract.js';
export { runVideoContract } from './run-video-contract.js';

export type { ProviderFactory } from './internal/helpers.js';
export type {
  RecordedHttpResponse,
  BaseFixtures,
  VisionFixtures,
  StreamFraming,
  StreamingFixtures,
  ToolStreamingFixtures,
  StructuredOutputFixtures,
  MultipleSystemMessagesFixtures,
  ParallelToolCallsFixtures,
  ReasoningFixtures,
  CacheControlFixtures,
  ToolResultImagesCase,
  ToolResultImagesFixtures,
  ToolCallSignatureFixtures,
  VideoCase,
  VideoFixtures,
  ContractFixtures,
} from './fixtures.js';
