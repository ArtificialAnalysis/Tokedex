import { GatewayError } from '@tokedex/engine';
import { validateAuthConfiguration } from './validate-auth.js';
import { narrowConfigShape } from './parse.js';
import type { GatewayConfig } from './types.js';

export function validateConfig(config: GatewayConfig): GatewayConfig {
  validateAuthConfiguration(config);
  const narrowed = narrowConfigShape(config, 'gateway');
  if (!Number.isInteger(narrowed.server.port) || narrowed.server.port < 0 || narrowed.server.port > 65_535) {
    throw new GatewayError('Configuration', 'gateway config: server.port must be an integer from 0 to 65535');
  }
  return narrowed;
}
