import { Hono, type MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { isGatewayError, type EnvSource } from '@tokedex/engine';
import { assembleGatedRoot, DEFAULT_CONTROL_PREFIX } from './assemble.js';
import type { GatewayController } from './controller.js';
import { requireMasterKey } from './router.js';

/**
 * A master-only gate for the control plane composed without user management.
 * A refusal answers exactly as the control plane's own error handler answers
 * a GatewayError, the only error `requireMasterKey` throws, so the gate's
 * place on the root is invisible on the wire.
 */
export function masterKeyGate(masterKeyVerifier: string, env: EnvSource): MiddlewareHandler {
  return async (c, next) => {
    try {
      requireMasterKey(c.req.header('authorization'), masterKeyVerifier, env);
    } catch (err) {
      if (!isGatewayError(err)) throw err;
      return c.json({ error: { message: err.message, type: err.openAiType, code: err.code } }, err.status as ContentfulStatusCode);
    }
    await next();
    return undefined;
  };
}

/**
 * A control sub-app served on its own behind the master-key gate the
 * standalone root registers on the control prefix, for tests that call its
 * routes without the prefix.
 */
export function masterGated(app: Hono, masterKeyVerifier: string, env: EnvSource): Hono {
  const root = new Hono();
  root.use('*', masterKeyGate(masterKeyVerifier, env));
  return root.route('/', app);
}

/**
 * The standalone root with the control plane behind the master-key gate and
 * nothing else: for control-plane tests that need no user management.
 */
export function masterGatedRoot(controller: GatewayController, controlPlane: Hono, masterKey: { readonly verifier: string; readonly env: EnvSource }): Hono {
  return assembleGatedRoot(controller, [{ prefix: DEFAULT_CONTROL_PREFIX, app: controlPlane }], [{ middleware: masterKeyGate(masterKey.verifier, masterKey.env), prefixes: [DEFAULT_CONTROL_PREFIX] }]);
}
