import type { ProviderCapability } from '@tokedex/core/provider-utils';

import type { ContractFixtures } from './fixtures.js';
import { runBaseContract } from './run-base-contract.js';
import { runVisionContract } from './run-vision-contract.js';
import { runStreamingContract } from './run-streaming-contract.js';
import { runToolStreamingContract } from './run-tool-streaming-contract.js';
import { runStructuredOutputContract } from './run-structured-output-contract.js';
import { runMultipleSystemMessagesContract } from './run-multiple-system-messages-contract.js';
import { runParallelToolCallsContract } from './run-parallel-tool-calls-contract.js';
import { runReasoningContract } from './run-reasoning-contract.js';
import { runCacheControlContract } from './run-cache-control-contract.js';
import { runToolResultImagesContract } from './run-tool-result-images-contract.js';
import { runVideoContract } from './run-video-contract.js';
import { runToolCallSignatureContract } from './run-tool-call-signature-contract.js';

/**
 * Single-entry provider contract runner. Inspects the provider's
 * declared capabilities and dispatches into the matching capability
 * suites. Base suite is always run.
 *
 * Capability ⇒ required fixtures (enforced at suite-registration time):
 *   • `vision`                       → `fixtures.vision`
 *   • `streaming`                    → `fixtures.streaming`
 *   • `toolCalling` + `streaming`    → `fixtures.toolStreaming`
 *   • `structuredOutput`             → `fixtures.structuredOutput`
 *   • `multipleSystemMessages`       → `fixtures.multipleSystemMessages`
 *   • `parallelToolCalls`            → `fixtures.parallelToolCalls`
 *   • `reasoning`                    → `fixtures.reasoning`
 *   • `cacheControlHints`            → `fixtures.cacheControlHints`
 *
 * Declared capability without matching fixtures throws BEFORE any
 * `describe(...)` runs — the invariant is: declared capability MUST be
 * contract-proven, and we don't want half-registered subtests when the
 * fixture bundle is incomplete. Capability NOT declared but fixtures
 * supplied is silently ignored (the fixtures contribute no contract
 * coverage; v0.1 doesn't warn).
 *
 * Adding a new capability suite means:
 *   1. add the fixture group + capability check in `validateFixtures`
 *   2. ship the corresponding `run<X>Contract(...)` runner
 *   3. providers that declare the capability supply the fixtures.
 */
export function runProviderContract(fixtures: ContractFixtures): void {
  // Inspect capabilities once via a throwaway provider instance. The
  // mock fetch is unused at this stage — we only read the static
  // capability set off the returned object.
  const probe = fixtures.makeProvider(globalThis.fetch);
  const caps = probe.capabilities;

  // Validate ALL fixtures upfront — a mid-dispatch throw would leave
  // earlier suites already registered with subtests that'd run against
  // a knowingly-broken setup. Pre-validation keeps node:test output
  // clean when a fixture is forgotten.
  validateFixtures(fixtures, caps);

  runBaseContract(fixtures.name, fixtures.makeProvider, fixtures.base);

  if (caps.has('vision') && fixtures.vision !== undefined) {
    runVisionContract(fixtures.name, fixtures.makeProvider, fixtures.vision);
  }

  if (caps.has('streaming') && fixtures.streaming !== undefined) {
    runStreamingContract(fixtures.name, fixtures.makeProvider, fixtures.streaming, fixtures.streamFraming);
  }

  if (caps.has('toolCalling') && caps.has('streaming') && fixtures.toolStreaming !== undefined) {
    runToolStreamingContract(fixtures.name, fixtures.makeProvider, fixtures.toolStreaming, fixtures.streamFraming);
  }

  if (caps.has('structuredOutput') && fixtures.structuredOutput !== undefined) {
    runStructuredOutputContract(fixtures.name, fixtures.makeProvider, fixtures.structuredOutput);
  }

  if (caps.has('multipleSystemMessages') && fixtures.multipleSystemMessages !== undefined) {
    runMultipleSystemMessagesContract(fixtures.name, fixtures.makeProvider, fixtures.multipleSystemMessages);
  }

  if (caps.has('parallelToolCalls') && fixtures.parallelToolCalls !== undefined) {
    runParallelToolCallsContract(fixtures.name, fixtures.makeProvider, fixtures.parallelToolCalls);
  }

  if (caps.has('reasoning') && fixtures.reasoning !== undefined) {
    runReasoningContract(fixtures.name, fixtures.makeProvider, fixtures.reasoning);
  }

  if (caps.has('cacheControlHints') && fixtures.cacheControlHints !== undefined) {
    runCacheControlContract(fixtures.name, fixtures.makeProvider, fixtures.cacheControlHints);
  }

  // Tool-result images have no dedicated capability flag (every codec supports
  // the widened content — natively or via the downgrade transform), so this
  // suite runs opt-in whenever the fixtures are supplied.
  if (fixtures.toolResultImages !== undefined) {
    runToolResultImagesContract(fixtures.name, fixtures.makeProvider, fixtures.toolResultImages);
  }

  // Tool-call thought signature has no capability flag either — runs opt-in
  // whenever the fixtures are supplied (Google only).
  if (fixtures.toolCallSignature !== undefined) {
    runToolCallSignatureContract(fixtures.name, fixtures.makeProvider, fixtures.toolCallSignature);
  }

  // Video has no capability flag either (Google is currently the only codec that
  // natively encodes it; the rest reject it in per-codec unit tests), so this
  // suite runs opt-in whenever the fixtures are supplied. The happy-path
  // response is borrowed from `base` so `VideoFixtures` keeps the exact shape
  // the Python/Rust ports mirror.
  if (fixtures.video !== undefined) {
    runVideoContract(
      fixtures.name,
      fixtures.makeProvider,
      fixtures.video,
      fixtures.base.basicNativeResponse
    );
  }
}

/**
 * Exported for unit-testing the capability ⇒ fixture invariant without
 * registering any subtests. Throws with a clear message naming the
 * capability + missing fixtures key.
 */
export function validateFixtures(fixtures: ContractFixtures, caps: ReadonlySet<ProviderCapability>): void {
  if (caps.has('vision') && fixtures.vision === undefined) {
    throw missingFixturesError(fixtures.name, 'vision', 'vision');
  }
  if (caps.has('streaming') && fixtures.streaming === undefined) {
    throw missingFixturesError(fixtures.name, 'streaming', 'streaming');
  }
  if (caps.has('toolCalling') && caps.has('streaming') && fixtures.toolStreaming === undefined) {
    throw missingFixturesError(fixtures.name, 'toolCalling + streaming', 'toolStreaming');
  }
  if (caps.has('structuredOutput') && fixtures.structuredOutput === undefined) {
    throw missingFixturesError(fixtures.name, 'structuredOutput', 'structuredOutput');
  }
  if (caps.has('multipleSystemMessages') && fixtures.multipleSystemMessages === undefined) {
    throw missingFixturesError(fixtures.name, 'multipleSystemMessages', 'multipleSystemMessages');
  }
  if (caps.has('parallelToolCalls') && fixtures.parallelToolCalls === undefined) {
    throw missingFixturesError(fixtures.name, 'parallelToolCalls', 'parallelToolCalls');
  }
  if (caps.has('reasoning') && fixtures.reasoning === undefined) {
    throw missingFixturesError(fixtures.name, 'reasoning', 'reasoning');
  }
  if (caps.has('cacheControlHints') && fixtures.cacheControlHints === undefined) {
    throw missingFixturesError(fixtures.name, 'cacheControlHints', 'cacheControlHints');
  }
}

function missingFixturesError(providerName: string, capability: string, fixturesKey: string): Error {
  return new Error(
    `Provider contract: "${providerName}" declares capability "${capability}" but ContractFixtures.${fixturesKey} is missing. ` +
      `Add the ${fixturesKey} fixtures or drop the capability from the provider's declared set.`
  );
}
