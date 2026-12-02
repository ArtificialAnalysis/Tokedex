import type { BehaviorContractDefinition } from './schemas.js';

/** Observations of native Chat output, not request-effort admission or defaults. */
export const CHAT_REASONING_OUTPUT = {
  behaviorContractId: 'behavior.chat.reasoning-output-observation.v1',
  capabilityId: 'reasoning.output-observation',
  semanticOperationId: 'chat.completions',
  phase: 'response',
  area: 'reasoning',
  parameterRequirements: [
    ...['tool-call', 'final'].flatMap((turn) => ['omitted', 'explicit'].map((effort) => ({
      parameterId: `observation.${turn}.${effort}.output`, required: false,
    }))),
    { parameterId: 'observation.witness-effort', required: false },
  ],
  requiredBehaviorContractIds: [],
} as const satisfies BehaviorContractDefinition;

export const CHAT_REASONING_OUTPUT_STATES = ['absent', 'null', 'empty', 'nonempty'] as const;
