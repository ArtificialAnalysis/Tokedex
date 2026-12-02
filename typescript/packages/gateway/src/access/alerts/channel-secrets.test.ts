// A Slack channel's sealed URL opens only as what it was sealed for: the
// channel and the version its record holds the URL at. An envelope moved to
// another channel, paired with another seal id, or put back after the URL
// moved on is refused, and a key that cannot seal refuses the write without
// naming why in the reply. The AAD a URL is sealed under is pinned byte for
// byte: an envelope already stored keeps opening. The Slack app's Client
// Secret is sealed under its own purpose and its connection: it never opens
// as a channel's URL, nor one as it, nor under a later connection.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { InMemoryKeyWrapper } from '@tokedex/credential-envelope';
import { generateKeyId } from '../../auth/key-id.js';
import { AccessApiError, type EntityId } from '../contract/index.js';
import {
  ALERT_CHANNEL_PROVIDER_SLOT,
  ALERT_SLACK_APP_PROVIDER_SLOT,
  alertSecretAad,
  openAlertField,
  sealAlertField,
  slackAppSecretBinding,
  type AlertSecretBinding,
} from './channel-secrets.js';

const wrapper = new InMemoryKeyWrapper();
const keyWrapper = () => wrapper;
const CHANNEL: EntityId<'ach'> = 'ach_01J9ZX0000000000000000SC01';
const OTHER: EntityId<'ach'> = 'ach_01J9ZX0000000000000000SC02';
const URL_VALUE = 'https://hooks.slack.com/services/T0000/B0000/canaryPathToken';
const quiet = () => undefined;

const slot = (version = 1, channelId = CHANNEL): AlertSecretBinding => ({ kind: 'channel_url', channelId, version });
const CONNECTION = 'Q2FuYXJ5Q29ubmVjdGlvbg';
const CLIENT_SECRET = 'canaryClientSecret0123456789';
const appSlot = (version = 1, connectionId = CONNECTION): AlertSecretBinding => ({ kind: 'slack_app_secret', connectionId, version });


describe('alert channel secrets', () => {
  it('opens a sealed URL as the URL of the channel it was sealed for, and holds no plaintext', async () => {
    const url = await sealAlertField(keyWrapper, slot(), URL_VALUE, quiet);
    assert.equal(await openAlertField(keyWrapper, slot(), url), URL_VALUE);
    assert.equal(JSON.stringify(url).includes('canaryPathToken'), false);
    assert.deepEqual((url.envelope as { aad?: unknown }).aad, alertSecretAad(slot(), url.sealId));
    assert.equal(alertSecretAad(slot(), url.sealId).providerSlot, ALERT_CHANNEL_PROVIDER_SLOT);
    assert.equal(alertSecretAad(slot(), url.sealId).credentialBindingId, `alert_channel/${CHANNEL}/url/${url.sealId}`);
  });


  it('refuses an envelope moved to another channel, or given another seal id', async () => {
    const url = await sealAlertField(keyWrapper, slot(), URL_VALUE, quiet);
    await assert.rejects(openAlertField(keyWrapper, slot(1, OTHER), url), 'moved to another channel');
    await assert.rejects(openAlertField(keyWrapper, slot(), { ...url, sealId: generateKeyId() }), 'paired with another seal id');
  });

  it('refuses an older URL put back after the channel\'s moved on', async () => {
    const before = await sealAlertField(keyWrapper, slot(1), URL_VALUE, quiet);
    const after = await sealAlertField(keyWrapper, slot(2), `${URL_VALUE}2`, quiet);
    assert.equal(await openAlertField(keyWrapper, slot(2), after), `${URL_VALUE}2`);
    await assert.rejects(openAlertField(keyWrapper, slot(2), before), 'the channel says the URL is at version 2');
  });


  it('seals the Slack app\'s Client Secret under its own purpose and connection, read from the app\'s record', async () => {
    assert.deepEqual(slackAppSecretBinding({ connectionId: CONNECTION, version: 2 }), appSlot(2));
    const secret = await sealAlertField(keyWrapper, appSlot(2), CLIENT_SECRET, quiet);
    assert.equal(await openAlertField(keyWrapper, appSlot(2), secret), CLIENT_SECRET);
    assert.equal(JSON.stringify(secret).includes(CLIENT_SECRET), false);
    assert.deepEqual((secret.envelope as { aad?: unknown }).aad, {
      tenantId: 'oss-single-tenant',
      credentialBindingId: `alert_slack_app/${CONNECTION}/client_secret/${secret.sealId}`,
      providerSlot: ALERT_SLACK_APP_PROVIDER_SLOT,
      credentialVersion: 2,
      schemaVersion: 1,
    });
    await assert.rejects(openAlertField(keyWrapper, appSlot(1), secret), 'an older version does not open');
    await assert.rejects(openAlertField(keyWrapper, appSlot(3), await sealAlertField(keyWrapper, appSlot(2), CLIENT_SECRET, quiet)), 'nor one sealed before the app moved on');
  });

  it('never opens an app secret as a channel\'s URL, nor a URL as the app\'s secret', async () => {
    const secret = await sealAlertField(keyWrapper, appSlot(1), CLIENT_SECRET, quiet);
    const url = await sealAlertField(keyWrapper, slot(1), URL_VALUE, quiet);
    await assert.rejects(openAlertField(keyWrapper, { kind: 'channel_url', channelId: CONNECTION, version: 1 }, secret), 'the app secret as a URL under its own id');
    await assert.rejects(openAlertField(keyWrapper, slot(1), secret), 'the app secret as a channel\'s URL');
    await assert.rejects(openAlertField(keyWrapper, appSlot(1, CHANNEL), url), 'a URL as the app secret');
    await assert.rejects(openAlertField(keyWrapper, appSlot(1), url), 'a URL as the app secret of a connection');
  });

  it('opens no secret sealed for an earlier connection, though a new connection starts again at version 1', async () => {
    const earlier = await sealAlertField(keyWrapper, appSlot(1), CLIENT_SECRET, quiet);
    // Disconnected, then connected again: a new connection, at version 1 once more.
    await assert.rejects(openAlertField(keyWrapper, appSlot(1, 'TmV4dENvbm5lY3Rpb25YWA'), earlier));
  });

  it('refuses the write, naming nothing, when the key cannot seal; the log says what kind of fault, never its message', async () => {
    const warnings: string[] = [];
    const broken = () => {
      throw new Error('cannot read /var/lib/aa/auth/credential-kek.json');
    };
    await assert.rejects(sealAlertField(broken, slot(), URL_VALUE, (message) => warnings.push(message)), (error: unknown) => {
      assert.ok(error instanceof AccessApiError);
      assert.equal(error.code, 'secret_storage_unavailable');
      assert.equal(error.status, 503);
      assert.equal(JSON.stringify(error.toBody()).includes('credential-kek'), false);
      assert.equal(JSON.stringify(error.toBody()).includes('canaryPathToken'), false);
      return true;
    });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /\(Error\)/);
    assert.equal(warnings[0]!.includes('credential-kek'), false);
  });
});
