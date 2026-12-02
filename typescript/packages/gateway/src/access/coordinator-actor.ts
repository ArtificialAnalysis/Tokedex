// The mutation coordinator's actor for a principal: `auditActorFor` without
// the fields a principal kind does not carry, so the coordinator's actor
// checks see exactly what the journal would record.

import type { CoordinatorActor } from '../control-plane/mutation-coordinator.js';
import { auditActorFor, type ControlPrincipal } from './contract/index.js';

export function coordinatorActorFor(principal: ControlPrincipal): CoordinatorActor {
  const audit = auditActorFor(principal);
  return {
    kind: audit.kind,
    authMethod: audit.authMethod,
    ...(audit.principal === undefined ? {} : { principal: audit.principal }),
    ...(audit.publicId === undefined ? {} : { publicId: audit.publicId }),
    ...(audit.credentialId === undefined ? {} : { credentialId: audit.credentialId }),
  };
}
