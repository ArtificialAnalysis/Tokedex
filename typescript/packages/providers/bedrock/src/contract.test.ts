// Provider contract: Converse declares streaming, toolCalling and vision, so
// those suites run beside base. Reasoning output decodes, but v1 carries no
// reasoning control, so the reasoning suite does not apply.

import { runProviderContract } from '@tokedex/_test-suite';
import { bedrockConverseContractFixtures } from './contract.fixtures.js';

runProviderContract(bedrockConverseContractFixtures);
