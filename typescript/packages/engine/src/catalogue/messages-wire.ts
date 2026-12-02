import type { CompiledDeployment } from '@tokedex/provider-configuration';
import { assertEndpointNative } from '@tokedex/provider-configuration/endpoint-native';
import { readMessagesWire, type MessagesWire } from '@tokedex/provider-configuration/native-registry/anthropic-messages';
import { CompiledBindingError } from './compiled-bindings.js';

export function deploymentMessagesWire(deployment: CompiledDeployment): MessagesWire {
  const read = readMessagesWire(deployment.native);
  if (read.kind === 'unregistered') throw new CompiledBindingError(`Deployment ${deployment.deploymentId} has no admitted Messages native wire block`);
  if (read.kind === 'invalid') throw new CompiledBindingError(`Deployment ${deployment.deploymentId} has an invalid Messages native block`);
  return read.wire;
}

export function assertDeploymentNative(deployment: CompiledDeployment, adapterId: string): void {
  if (deployment.native !== undefined && deployment.native.adapterId !== adapterId) {
    throw new CompiledBindingError(`Deployment ${deployment.deploymentId} native adapter does not match its installed manifest`);
  }
  try { assertEndpointNative(deployment.native, adapterId, `Deployment ${deployment.deploymentId}`); }
  catch (error) { throw new CompiledBindingError(`Deployment ${deployment.deploymentId} native block is not admitted: ${String(error)}`); }
}
