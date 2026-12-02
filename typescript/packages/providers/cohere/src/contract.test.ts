// Provider contract: Cohere declares streaming, toolCalling, structuredOutput,
// reasoning and vision, so those suites run beside base.

import { runProviderContract } from '@tokedex/_test-suite';
import { cohereContractFixtures } from './contract.fixtures.js';

runProviderContract(cohereContractFixtures);
