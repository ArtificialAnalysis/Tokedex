// The controller a standalone gateway serves through. The control-plane invariant
// suites iterate over these controllers, so the invariants they protect are proved
// for the controller that serves.

import type { EnvSource } from '@tokedex/engine';
import type { StoreState } from '../config/store-state.js';
import { createCompiledGatewayController } from '../compiled/controller.js';
import { createCompiledGatewayDepsFromStore, type CompiledGatewayFromStoreOptions } from '../compiled/from-store.js';
import { type InstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { type GatewayController } from './controller.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import type { DeploymentPriceInputs } from '../pricing/pricer.js';

export interface ControllerHostOptions {
  readonly baseEnv: EnvSource;
  /** Opens every primed stored credential, as legacy custody resolution does. */
  readonly resolveSealedKeys?: (state: StoreState) => Readonly<Record<string, string>>;
  /**
   * The clock, the provider transport (so a test answers upstream calls in
   * process), the request log, User Management's holder and limits gate, as
   * the standalone runtime hands them to the gateway, and the observability
   * recorder, and the operator tier that serves the stored custom models.
   */
  readonly dataPlane?: Pick<CompiledGatewayFromStoreOptions, 'now' | 'fetchImpl' | 'logger' | 'userManagement' | 'observability' | 'traceByDefault' | 'operatorModels'>;
  /** Each deployment's own price, in every gateway snapshot the controller builds; none by default. */
  readonly deploymentPrices?: DeploymentPriceInputs;
  /** The installed authority the gateway serves; the shipped one by default. */
  readonly installed?: InstalledCompiledGatewayAuthority;
}

export interface ControllerHost {
  readonly name: 'compiled';
  create(initial: StoreState, options: ControllerHostOptions): GatewayController;
}

export function createTestCompiledController(initial: StoreState, options: ControllerHostOptions): GatewayController {
  const { authority } = options.installed ?? defaultTestAuthority();
  const { resolveSealedKeys, deploymentPrices } = options;
  const { now, fetchImpl, logger, userManagement, observability, traceByDefault, operatorModels } = options.dataPlane ?? {};
  return createCompiledGatewayController(initial, {
    createDeps: (state) => ({ ...(deploymentPrices === undefined ? {} : { deploymentPrices }), ...createCompiledGatewayDepsFromStore({
      state,
      baseEnv: options.baseEnv,
      authority, installed: authority,
      ...(resolveSealedKeys === undefined ? {} : {
        resolveSealedKey: (current, name) => resolveSealedKeys(current)[name] ?? '',
        isSealedKeyReady: (current, name) => (resolveSealedKeys(current)[name] ?? '') !== '',
      }),
      ...(now === undefined ? {} : { now }),
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
      ...(logger === undefined ? {} : { logger }),
      ...(userManagement === undefined ? {} : { userManagement }),
      ...(observability === undefined ? {} : { observability }),
      ...(traceByDefault === undefined ? {} : { traceByDefault }),
      ...(operatorModels === undefined ? {} : { operatorModels }),
    }) }),
  });
}

export const CONTROLLER_HOSTS: readonly ControllerHost[] = [
  { name: 'compiled', create: createTestCompiledController },
];
