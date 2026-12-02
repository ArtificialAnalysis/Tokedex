// Provider contract — single-entry capability-driven runner. Inspects
// the provider's declared capabilities and dispatches into the matching
// per-capability suites. Declared cap without matching fixtures throws
// at setup (see `_test-suite/run-provider-contract.ts`).

import { runProviderContract } from '@tokedex/_test-suite';
import { openAiContractFixtures } from './contract.fixtures.js';

runProviderContract(openAiContractFixtures);
