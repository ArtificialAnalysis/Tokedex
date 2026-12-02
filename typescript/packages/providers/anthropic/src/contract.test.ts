// Provider contract — single-entry capability-driven runner. Inspects
// the provider's declared capabilities and dispatches into the matching
// per-capability suites. Anthropic declares: streaming, toolCalling,
// parallelToolCalls, structuredOutput, vision, reasoning,
// cacheControlHints, multipleSystemMessages — so base + vision +
// streaming + tool-streaming + structured-output run. structuredOutput is
// reached via the forced synthetic-tool hack (no native JSON-schema mode).

import { runProviderContract } from '@tokedex/_test-suite';
import { anthropicContractFixtures } from './contract.fixtures.js';

runProviderContract(anthropicContractFixtures);
