import * as z from 'zod';

// Cross-model failover may also move on an upstream context-length refusal
// before commitment; a DeploymentGroup's same-model classes cannot name it.
export const ModelGroupFailureClassSchema = z.enum([
  'provider-unavailable', 'rate-limited', 'timeout', 'transport-error', 'context-length-exceeded',
]);
