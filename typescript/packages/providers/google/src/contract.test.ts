// Provider contract — single-entry capability-driven runner. Google
// declares: streaming, toolCalling, structuredOutput, reasoning, vision —
// so base + vision + streaming + tool-streaming + structured-output +
// reasoning run. structuredOutput is reached via Google's NATIVE JSON mode
// (responseMimeType + responseJsonSchema), no tool-call hack.

import { runProviderContract } from '@tokedex/_test-suite';
import { googleContractFixtures } from './contract.fixtures.js';

runProviderContract(googleContractFixtures);
