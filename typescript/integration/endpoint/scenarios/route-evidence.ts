import type { ProbeResponse } from "../run/types.ts";

function routeEvidence(response: ProbeResponse) {
  let fidelityDecision;
  try {
    const encoded = response.headers["x-tokedex-fidelity-v1"];
    fidelityDecision = encoded === undefined ? undefined : JSON.parse(encoded);
  } catch {
    fidelityDecision = undefined;
  }
  return {
    provider: response.headers["x-tokedex-provider"],
    provider_model: response.headers["x-tokedex-model"],
    deployment: response.headers["x-tokedex-deployment"],
    strategy: response.headers["x-tokedex-strategy"],
    fidelity_policy: response.headers["x-tokedex-fidelity-policy"],
    fidelity_decision: fidelityDecision,
    local_provider: response.headers["x-tokedex-local-provider"],
  };
}

export { routeEvidence };
