// Provider contract — single-entry capability-driven runner. The
// local-LLM client opts into every gated suite by declaring the
// corresponding capabilities via the `openAiCompatible({ capabilities })`
// option (see contract.fixtures.ts). Real-world consumers configure
// `capabilities` per model.
//
// Both `lmStudio()` and `ollama()` are thin wrappers around the same
// `openAiCompatible` factory, so the contract only needs to run once at
// this layer.

import { runProviderContract } from '@tokedex/_test-suite';
import { localLlmContractFixtures } from './contract.fixtures.js';

runProviderContract(localLlmContractFixtures);
