// The channel writer on its own: who set a destination, as every view names
// them, and a Slack channel's URL replaced with nothing else about it
// changing, the way a write that names only the URL replaces it. The routes'
// own suite covers the paste form's create and edit through it.

import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { InMemoryKeyWrapper } from '@tokedex/credential-envelope';
import { MASTER } from '../access.fixtures.js';
import { accessHarness, type AccessHarness } from '../control-plane.fixtures.js';
import { AccessApiError } from '../contract/index.js';
import { parseAlertChannelSecrets } from '../../limits/alert-channels.js';
import { ALERT_CHANNEL_SECRET_KIND, LIMITS_NAMESPACE, type SlackAlertChannel } from '../../limits/entities.js';
import { slackHookUrl } from './alerts.fixtures.js';
import { alertSecretSlot, openAlertField } from './channel-secrets.js';
import { createAlertChannelWriter, type AlertChannelWriter } from './channel-writer.js';

const HOOK_TOKEN = 'canaryWriterToken51c2';

/** A channel's other fields as they stand, as a write naming only the URL lays them. */
const keep = ({ name, enabled, filter }: SlackAlertChannel) => ({ name, enabled, filter });

describe('alert channel writer', () => {
  let harness: AccessHarness;
  let writer: AlertChannelWriter;
  const wrapper = new InMemoryKeyWrapper();
  const keyWrapper = () => wrapper;
  beforeAll(async () => {
    harness = await accessHarness({ alerts: { keyWrapper } });
    writer = createAlertChannelWriter({ service: harness.runtime.service, keyWrapper, now: () => harness.now, warn: (message) => harness.warnings.push(message) });
  });
  afterAll(async () => {
    await harness.close();
  });


  it('replaces only the URL when nothing else changes, and refuses a version the channel has moved past', async () => {
    const created = await writer.createSlack(MASTER, { name: 'Ops', enabled: false, filter: { minThreshold: 50, workspaceIds: null, perKeyDefaults: true }, url: slackHookUrl(HOOK_TOKEN), slack: null });
    assert.equal(created.destinationVersion, 1);
    const next = slackHookUrl(`${HOOK_TOKEN}2`);
    const moved = await writer.replaceSlackDestination(MASTER, { channelId: created.channelId, expectVersion: 1, url: next, slack: null, common: keep });
    assert.deepEqual({ ...moved, updatedAt: created.updatedAt }, { ...created, destinationVersion: 2 });
    const sealed = async () => parseAlertChannelSecrets((await harness.store.getEntity(LIMITS_NAMESPACE, ALERT_CHANNEL_SECRET_KIND, created.channelId))!.body);
    assert.equal(await openAlertField(keyWrapper, alertSecretSlot(moved), (await sealed()).url), next);
    const event = (await harness.journal()).filter((record) => record['eventType'] === 'control.change.requested').at(-1)!['data'] as Record<string, unknown>;
    assert.deepEqual([event['action'], event['changedFields']], ['alert_channel.update', ['alertDestination']]);

    await assert.rejects(writer.replaceSlackDestination(MASTER, { channelId: created.channelId, expectVersion: 1, url: slackHookUrl(`${HOOK_TOKEN}3`), slack: null, common: keep }), (error: unknown) => {
      assert.ok(error instanceof AccessApiError);
      assert.equal(error.code, 'write_conflict');
      return true;
    });
    assert.equal(await openAlertField(keyWrapper, alertSecretSlot(moved), (await sealed()).url), next, 'the URL it replaced stays');
  });
});
