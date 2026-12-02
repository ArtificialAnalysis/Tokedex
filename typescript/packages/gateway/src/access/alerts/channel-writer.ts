// Where a Slack channel's incoming-webhook URL is written, whichever route
// sets it (pasted, or made by Slack through Add to Slack), and the view every
// channel route answers with.
//
// The URL is sealed before the mutation runs (a plan is synchronous), at the
// version the channel will hold it at. The plan writes the channel and its
// sealed record in one commit; when another write replaced the URL in the
// meantime it refuses (`write_conflict`) rather than store an envelope that
// would not open. Each write is one audited `alert_channel.*` event naming
// the fields it changed, never their values, and records who made it as who
// set where the channel sends. With the URL goes what Add to Slack learned of
// where it posts, or nothing for a pasted URL, which could point anywhere:
// the view names the Slack channel and Slack workspace of a channel added
// through Add to Slack, and never anything of its URL.

import { randomUUID } from 'node:crypto';
import type { KeyWrapper } from '@tokedex/credential-envelope';
import type { AlertChannelPersonView, AlertChannelSlackView, AlertChannelView as DashboardAlertChannelView, SetByView } from '@tokedex/gateway-dashboard/user-management';
import { AccessApiError, iso, newEntityId, requirementAllows, type ActorRef, type ControlPrincipal, type EntityId } from '../contract/index.js';
import { userGrants } from '../principal-grants.js';
import { actorRef, type AccessService } from '../service.js';
import type { AccessModel } from '../snapshot-builder.js';
import { alertChannelSecretRef, type AlertChannelSecrets } from '../../limits/alert-channels.js';
import type { AlertChannel, AlertChannelFilter, SlackAlertChannel, SlackWebhookMeta } from '../../limits/entities.js';
import { assertFilterWorkspaces, changedCommonFields, sameJson, type AlertChannelCommon } from './channel-fields.js';
import { alertSecretSlot, sealAlertField } from './channel-secrets.js';
import { ALERT_ADMIN } from './route-rows.js';
import { slackManageUrl } from './slack-api.js';

export interface AlertChannelView extends DashboardAlertChannelView {
  readonly object: 'alert_channel';
  readonly filter: AlertChannelFilter;
}

/** One `alert_channel.*` event: the channel it changed and the fields it names. */
export function alertChannelAudit(verb: 'create' | 'update' | 'delete', channelId: string, changedFields: readonly string[] | ((model: AccessModel) => readonly string[])) {
  return { action: `alert_channel.${verb}`, resource: { type: 'alert_channel', id: channelId }, scope: { workspaceId: null }, changedFields };
}

/** A stored channel as a draft: the write stamps its times again. */
export function draftOf<C extends AlertChannel>(channel: C): Omit<C, 'createdAt' | 'updatedAt'> {
  const { createdAt: _created, updatedAt: _updated, ...draft } = channel;
  return draft;
}

/** Who set something, by name, and whether they could still set it now. */
export function setByView(ref: ActorRef, model: AccessModel, now: number): SetByView {
  // The master key administers whatever it is; anyone else, while they hold the routes' permission.
  if (ref.kind === 'master_key') return { kind: ref.kind, id: ref.id, displayName: null, current: true };
  const user = ref.kind === 'user' && ref.id !== null ? model.identity.users.get(ref.id) : undefined;
  const current = user !== undefined && user.status === 'active'
    && requirementAllows(ALERT_ADMIN, { grants: userGrants(user, model, now), resource: {}, principalUserId: user.id, unrestricted: false });
  return { kind: ref.kind, id: ref.id, displayName: user?.displayName ?? null, current };
}

export interface AlertChannelWriterOptions {
  readonly service: AccessService;
  /** The key-encryption key channel secrets are sealed with. */
  readonly keyWrapper: () => KeyWrapper;
  readonly now: () => number;
  readonly warn: (message: string) => void;
}

export interface AlertChannelWriter {
  /** A channel as the routes show it, read against `model` (the service's, by default). */
  view(channel: AlertChannel, model?: AccessModel): AlertChannelView;
  /** A new Slack channel sending to `url`, with `slack` describing it (null for a pasted URL), as it was committed. */
  createSlack(principal: ControlPrincipal, draft: AlertChannelCommon & { readonly url: string; readonly slack: SlackWebhookMeta | null }): Promise<SlackAlertChannel>;
  /**
   * A Slack channel's URL replaced, at the version after `expectVersion`,
   * the one its caller read; refused (`write_conflict`) once the channel has
   * moved past it. `slack` replaces what describes it (null for a pasted
   * URL). `common` lays the request's other fields over the channel as the
   * plan finds it, in the same commit; without it they are kept.
   */
  replaceSlackDestination(principal: ControlPrincipal, change: {
    readonly channelId: EntityId<'ach'>;
    readonly expectVersion: number;
    readonly url: string;
    readonly slack: SlackWebhookMeta | null;
    readonly common?: (current: SlackAlertChannel) => AlertChannelCommon;
  }): Promise<SlackAlertChannel>;
}

/** A channel's own name, enabled flag and filter, kept as they are. */
function keepCommon({ name, enabled, filter }: AlertChannel): AlertChannelCommon {
  return { name, enabled, filter };
}

function writeConflict(): AccessApiError {
  return new AccessApiError('write_conflict', 'the channel changed while this edit was being saved; re-read it and retry');
}

export function createAlertChannelWriter(options: AlertChannelWriterOptions): AlertChannelWriter {
  const { service, keyWrapper, warn } = options;
  const clock = options.now;

  function mutateOptions() {
    return { requestId: randomUUID() };
  }

  /** A Slack channel's URL, sealed for the version the channel will hold it at. */
  function sealUrl(channel: Parameters<typeof alertSecretSlot>[0], url: string) {
    return sealAlertField(keyWrapper, alertSecretSlot(channel), url, warn);
  }

  /** The Slack channel a write just committed, as this replica's model now holds it. */
  function committed(channelId: string): SlackAlertChannel {
    const channel = service.model().limitsRecords.alertChannels.find((entry) => entry.channelId === channelId);
    if (channel?.kind !== 'slack') throw new AccessApiError('not_found', 'not found');
    return channel;
  }

  return {
    view(channel, model = service.model()) {
      const now = clock();
      const base = {
        object: 'alert_channel' as const,
        id: channel.channelId,
        kind: channel.kind,
        name: channel.name,
        enabled: channel.enabled,
        filter: channel.filter,
        destinationSetBy: setByView(channel.destinationSetBy, model, now),
        createdAt: iso(channel.createdAt),
        updatedAt: iso(channel.updatedAt),
      };
      if (channel.kind === 'email') {
        const people = channel.people.map((id): AlertChannelPersonView => {
          const user = model.identity.users.get(id);
          return { id, displayName: user?.displayName ?? null, email: user?.email ?? null, emailVerified: user?.emailVerified ?? false, status: user?.status ?? null };
        });
        return { ...base, email: { people, addresses: channel.addresses }, slack: null };
      }
      // Its URL is its credential, so nothing of it: only the Slack channel and Slack workspace Add to Slack named.
      const meta = channel.slack;
      const slack: AlertChannelSlackView | null = meta === null ? null : {
        channelName: meta.channelName,
        teamName: meta.teamName,
        manageUrl: slackManageUrl(meta.appId),
        currentApp: meta.clientId === model.limitsRecords.alertSlackApp?.clientId,
      };
      return { ...base, email: null, slack };
    },

    async createSlack(principal, { name, enabled, filter, url, slack }) {
      const channelId = newEntityId('ach', clock());
      const destinationVersion = 1;
      const destinationSetBy = actorRef(principal);
      const secrets: AlertChannelSecrets = { url: await sealUrl({ channelId, destinationVersion }, url) };
      await service.mutate(principal, {
        ...alertChannelAudit('create', channelId, ['alertChannelName', 'alertChannelEnabled', 'alertFilter', 'alertDestination']),
        plan: (tx) => {
          assertFilterWorkspaces(tx, filter);
          tx.alertChannels.create({ channelId, kind: 'slack', name, enabled, filter, destinationSetBy, destinationVersion, slack }, secrets);
        },
      }, mutateOptions());
      return committed(channelId);
    },

    async replaceSlackDestination(principal, { channelId, expectVersion, url, slack, common = keepCommon }) {
      const destinationSetBy = actorRef(principal);
      // Sealed for the version after the one the caller read; the plan refuses it over any other.
      const sealedUrl = await sealUrl({ channelId, destinationVersion: expectVersion + 1 }, url);
      await service.mutate(principal, {
        // Judged against the channel the plan reads, which may be newer than the caller's.
        ...alertChannelAudit('update', channelId, (model) => {
          const current = model.limitsRecords.alertChannels.find((entry) => entry.channelId === channelId);
          return current?.kind === 'slack' ? [...changedCommonFields(current, common(current)), 'alertDestination'] : [];
        }),
        // Read so the sealed record is written over, not planned as a new one.
        prefetch: [alertChannelSecretRef(channelId)],
        plan: (tx) => {
          const current = tx.alertChannels.get(channelId);
          if (current === undefined || current.kind !== 'slack') throw new AccessApiError('not_found', 'not found');
          const fields = common(current);
          // A filter the channel already had was held to the gateway's workspaces when it was set.
          if (!sameJson(fields.filter, current.filter)) assertFilterWorkspaces(tx, fields.filter);
          // What was sealed is bound to the version it was sealed for.
          if (current.destinationVersion !== expectVersion) throw writeConflict();
          tx.alertChannels.update({ ...draftOf(current), ...fields, destinationVersion: current.destinationVersion + 1, destinationSetBy, slack }, { url: sealedUrl });
        },
      }, mutateOptions());
      return committed(channelId);
    },
  };
}
