// The Slack app inside one access transaction, and its sealed half.
//
// Written like a channel: staged by the plan, committed with whatever else
// the plan stages, audited as the mutation's `alert_slack_app.*` event and
// replicated through the change log. Its shape and how the model reads it are
// in `entities.ts`; these are the writes, held to the same parser on the way
// in, so nothing is stored that the model would read as no app.
//
// Its sealed Client Secret (`alert_slack_app_secret`, under the app's id) is
// written in the same commit as the app, and never read here: Add to Slack
// opens it from the store, outside any change. It is not in the model, so a
// plan stages over it only when its mutation prefetched it
// (`alertSlackAppSecretRef`): a write over one that was not prefetched would
// be planned as a create and lose its record race, and a removal would leave
// it behind. Removing the app removes its sealed record with it.

import type { AccessJson, EntityRef } from '@tokedex/ports';
import { AccessApiError, isRecord } from '../access/contract/index.js';
import { parseSealedField, serializeSealedRecord, type SealedAlertField } from './alert-channels.js';
import {
  ALERT_SLACK_APP_ID,
  ALERT_SLACK_APP_KIND,
  ALERT_SLACK_APP_SECRET_KIND,
  LIMITS_NAMESPACE,
  LimitsEntityError,
  parseAlertSlackAppBody,
  serializeAlertSlackApp,
  type AlertSlackApp,
} from './entities.js';
import type { LimitsTxStaging } from './limits-tx.js';

/** The Slack app's sealed record: its Client Secret. */
export interface AlertSlackAppSecrets {
  readonly clientSecret: SealedAlertField;
}

export function parseAlertSlackAppSecrets(body: unknown): AlertSlackAppSecrets {
  if (!isRecord(body)) throw new LimitsEntityError('alert_slack_app_secret', 'the Slack app\'s sealed record is an object');
  return { clientSecret: parseSealedField(body['clientSecret'], 'clientSecret') };
}

/** What a mutation prefetches to read, write over or remove the Slack app's sealed record. */
export function alertSlackAppSecretRef(): EntityRef {
  return { namespace: LIMITS_NAMESPACE, kind: ALERT_SLACK_APP_SECRET_KIND, id: ALERT_SLACK_APP_ID };
}

export interface AlertSlackAppOps {
  /** The app as staged; undefined when none is connected, or this build cannot read it. */
  get(): AlertSlackApp | undefined;
  /** Whether an app is stored as staged, readable by this build or not. */
  exists(): boolean;
  /** Connects an app, or replaces its credentials, with its sealed record; a write on the same connection keeps when it began. */
  put(draft: Omit<AlertSlackApp, 'createdAt' | 'updatedAt'>, secrets: AlertSlackAppSecrets): AlertSlackApp;
  /** Removes the app, readable by this build or not, and its sealed record (prefetched). */
  remove(): void;
}

function refused(error: unknown): never {
  if (error instanceof LimitsEntityError) throw new AccessApiError('validation_failed', error.message, { param: error.param });
  throw error;
}

export function createAlertSlackAppOps(staging: LimitsTxStaging, now: number): AlertSlackAppOps {
  function stored(): AlertSlackApp | undefined {
    const entity = staging.current(ALERT_SLACK_APP_KIND, ALERT_SLACK_APP_ID);
    if (entity === undefined) return undefined;
    try {
      return parseAlertSlackAppBody(entity.id, entity.body);
    } catch {
      return undefined;
    }
  }

  function stage(kind: string, body: { readonly [field: string]: AccessJson }): void {
    staging.put({ namespace: LIMITS_NAMESPACE, kind, id: ALERT_SLACK_APP_ID, uniqueKey: null, parentId: null, status: null, body, deletedAt: null });
  }

  return {
    get: stored,
    exists: () => staging.current(ALERT_SLACK_APP_KIND, ALERT_SLACK_APP_ID) !== undefined,
    put(draft, secrets) {
      const before = stored();
      const app: AlertSlackApp = { ...draft, createdAt: before?.connectionId === draft.connectionId ? before.createdAt : now, updatedAt: now };
      const body = serializeAlertSlackApp(app);
      const sealed = serializeSealedRecord(secrets);
      try {
        parseAlertSlackAppBody(ALERT_SLACK_APP_ID, body);
        parseAlertSlackAppSecrets(sealed);
      } catch (error) {
        refused(error);
      }
      stage(ALERT_SLACK_APP_KIND, body);
      stage(ALERT_SLACK_APP_SECRET_KIND, sealed);
      return app;
    },
    remove() {
      if (staging.current(ALERT_SLACK_APP_KIND, ALERT_SLACK_APP_ID) === undefined) throw new AccessApiError('not_found', 'no Slack app is connected');
      staging.remove(ALERT_SLACK_APP_KIND, ALERT_SLACK_APP_ID);
      // Purged only when prefetched (or staged here): the commit removes what its plan read.
      staging.remove(ALERT_SLACK_APP_SECRET_KIND, ALERT_SLACK_APP_ID);
    },
  };
}
