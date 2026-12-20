import { readUpgrade, stableGatewayVersion, type NodeUpgradeCheck } from '@tokedex/gateway-dashboard';
import { randomUUID } from 'node:crypto';
import { AccessApiError, isRecord, type ControlPrincipal, type ReleaseDto } from '../access/contract/index.js';
import { dispatchAuthorized, type AccessService } from '../access/service.js';
import { coordinatorActorFor } from '../access/coordinator-actor.js';
import type { MutationCoordinator } from '../control-plane/mutation-coordinator.js';

const channel = 'tokedex.node-upgrade.v1';
type Action = 'connect' | 'check' | 'upgrade';
interface LauncherPipe {
  readonly connected: boolean;
  request(action: Action, ticket?: string): Promise<unknown>;
}

// A request owns its listeners only until its matching reply, disconnect or deadline.
const parent: LauncherPipe = {
  get connected() { return process.connected && process.send !== undefined; },
  request(action, ticket) {
    return new Promise((resolve) => {
      const id = randomUUID();
      // A check can include npm lookup, installation and catalogue comparison. A switch repeats the comparison.
      const deadline = { connect: 5_000, check: 360_000, upgrade: 150_000 };
      const timer = setTimeout(disconnected, deadline[action]);
      function finish(value: unknown) {
        clearTimeout(timer);
        process.off('message', receive);
        process.off('disconnect', disconnected);
        resolve(value);
      }
      function disconnected() { finish(undefined); }
      function receive(message: unknown) {
        if (isRecord(message) && message['channel'] === channel && message['id'] === id) finish(message['data']);
      }
      if (!process.connected || !process.send) return disconnected();
      process.on('message', receive);
      process.once('disconnect', disconnected);
      try {
        process.send({ channel, id, action, ...(ticket === undefined ? {} : { ticket }) }, (error: unknown) => {
          if (error) disconnected();
        });
      } catch { disconnected(); }
    });
  },
};

export interface ManagedNode {
  launcher(): ReleaseDto['launcher'];
  check(principal: ControlPrincipal, service: AccessService): Promise<NodeUpgradeCheck>;
  upgrade(principal: ControlPrincipal, ticket: string, service: AccessService): Promise<void>;
}

function ownerSession(principal: ControlPrincipal): string {
  if (principal.via.method !== 'session' || principal.kind === 'management_key') {
    throw new AccessApiError('session_required', 'sign in to manage the local gateway');
  }
  return [principal.kind, principal.kind === 'user' ? principal.userId : principal.credentialFingerprint, principal.via.sessionId].join('/');
}

const stale = () => new AccessApiError('plan_stale', 'Check the local gateway again before upgrading.');

/** The parent stages one candidate. A new check supersedes the last browser grant, even if it fails. */
export async function connectManagedNode(version: string, coordinator: MutationCoordinator, restart: () => void,
  pipe: LauncherPipe = parent): Promise<ManagedNode | undefined> {
  if (!pipe.connected || !stableGatewayVersion(version) || coordinator.mode !== 'local-required') return undefined;
  const hello = await pipe.request('connect');
  if (!isRecord(hello) || hello['version'] !== version || !stableGatewayVersion(hello['cliVersion'])) return undefined;
  const { cliVersion, previous } = hello;
  if (previous !== undefined && previous !== 'upgraded') return undefined;
  const launcher: NonNullable<ReleaseDto['launcher']> = { cliVersion, ...(previous === undefined ? {} : { previous }) };
  let grant: { owner: string; ticket: string; nonce: string } | undefined;
  let busy = false;
  let accepted = false;
  return {
    launcher: () => pipe.connected && !accepted ? launcher : undefined,
    async check(principal, service) {
      const owner = ownerSession(principal);
      if (busy || accepted || !pipe.connected) return { state: 'failed' };
      busy = true;
      grant = undefined;
      try {
        const reply = await dispatchAuthorized(service, principal, (current) => {
          if (ownerSession(current) !== owner) throw stale();
          return pipe.request('check');
        });
        const result = readUpgrade(reply, version);
        if (!pipe.connected) return { state: 'failed' };
        if (!('ticket' in result)) return result;
        const ticket = randomUUID();
        grant = { owner, ticket, nonce: result.ticket };
        return { ...result, ticket };
      } finally { busy = false; }
    },
    async upgrade(principal, ticket, service) {
      if (!pipe.connected || accepted || busy || !grant || grant.ticket !== ticket || grant.owner !== ownerSession(principal)) throw stale();
      const { nonce, owner } = grant;
      grant = undefined;
      busy = true;
      try {
        await coordinator.runMutation({
          action: 'gateway.upgrade.request', source: 'control_http', actor: coordinatorActorFor(principal),
        }, {
          prepare: () => nonce,
          persist: async (value) => {
            // The request body and the durable intent may both have waited since the gate ran.
            const reply = await dispatchAuthorized(service, principal, (current) => {
              if (ownerSession(current) !== owner) throw stale();
              return pipe.request('upgrade', value);
            });
            if (!isRecord(reply) || reply['state'] !== 'accepted' || !pipe.connected) throw stale();
          },
          activate: () => { accepted = true; },
        });
        if (!accepted || !pipe.connected) throw stale();
        restart();
      } finally { busy = false; }
    },
  };
}
