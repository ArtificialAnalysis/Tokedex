// The Slack app manifest and the links that open Slack's Create New App form
// with it. The app turns on incoming webhooks alone, keeps token rotation and
// PKCE off, and lists a Redirect URL only when there is an https public URL
// to put it on. That OAuth variant lists only `team:read`, so Slack creates
// it without asking for a Slack channel, and Add to Slack asks for both
// scopes; the webhook-only link is always there, listing no Redirect URL and
// both scopes. Both have the bot user Slack requires beside a bot scope.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { SLACK_CREATE_APP_PREFIX } from '@tokedex/gateway-dashboard/alert-slack-install-codes';
import { parsePublicUrl } from '../identity/http-guards.js';
import { SLACK_APP_NAME, SLACK_BOT_DISPLAY_NAME, SLACK_BOT_SCOPES, slackAppManifest, slackCreateAppLinks, slackRedirectUrl, type SlackAppManifest } from './slack-manifest.js';

/** The manifest a link carries, as Slack reads it back. */
function manifestOf(link: string): SlackAppManifest {
  assert.ok(link.startsWith(SLACK_CREATE_APP_PREFIX), link);
  return JSON.parse(decodeURIComponent(link.slice(SLACK_CREATE_APP_PREFIX.length))) as SlackAppManifest;
}

describe('the Slack app manifest', () => {
  it('turns on incoming webhooks and nothing else, lists team:read alone, and token rotation, org-wide deployment, socket mode and PKCE off', () => {
    const manifest = slackAppManifest({ redirectUrl: 'https://gw.example.com/alerts/slack/', publicHost: 'gw.example.com' });
    assert.deepEqual(manifest, {
      display_information: { name: 'Tokedex spend alerts', description: 'Spend alerts from gw.example.com' },
      features: { bot_user: { display_name: 'tokedex-spend-alerts', always_online: false } },
      oauth_config: { redirect_urls: ['https://gw.example.com/alerts/slack/'], scopes: { bot: ['team:read'] } },
      settings: { incoming_webhooks: { incoming_webhooks_enabled: true }, org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false },
    });
    // Listing incoming-webhook makes Slack's Create and Install ask for a Slack channel that Add to Slack asks for again.
    assert.equal(JSON.stringify(manifest).includes('incoming-webhook'), false, 'Add to Slack asks for it itself');
    assert.deepEqual(SLACK_BOT_SCOPES, ['incoming-webhook', 'team:read'], 'what Add to Slack asks for: everything the app lists, and the webhook');
    assert.match(SLACK_BOT_DISPLAY_NAME, /^[a-z0-9._-]{1,80}$/, 'a display name Slack accepts');
    assert.ok([...SLACK_APP_NAME].length <= 35, 'Slack allows a name of at most 35 characters');
    assert.equal(JSON.stringify(manifest).includes('pkce'), false, 'turning PKCE on cannot be undone in Slack');
  });

  it('lists a Redirect URL only when given one, and names the host only within Slack\'s 140 characters', () => {
    const webhookOnly = slackAppManifest({ redirectUrl: null, publicHost: null });
    assert.equal('redirect_urls' in webhookOnly.oauth_config, false);
    // Created and installed at once, so Slack asks for the Slack channel and makes its webhook there.
    assert.deepEqual(webhookOnly.oauth_config.scopes, { bot: ['incoming-webhook', 'team:read'] });
    // Slack answers "Oauth requires bot_user" to a bot scope without one, and refuses the manifest.
    assert.deepEqual(webhookOnly.features, { bot_user: { display_name: 'tokedex-spend-alerts', always_online: false } });
    assert.equal(webhookOnly.display_information.description, 'Spend alerts from a Tokedex gateway');
    const long = `${'a'.repeat(63)}.${'b'.repeat(63)}.example.com`;
    assert.equal(slackAppManifest({ redirectUrl: null, publicHost: long }).display_information.description, 'Spend alerts from a Tokedex gateway');
    for (const host of ['gw.example.com', 'gw.example.com:8443', '[::1]:4000']) {
      const { description } = slackAppManifest({ redirectUrl: null, publicHost: host }).display_information;
      assert.equal(description, `Spend alerts from ${host}`);
      assert.ok(description.length <= 140);
    }
  });

});

describe('the Slack app links for a replica', () => {

  it('makes only the webhook-only link without an https public URL', () => {
    for (const raw of [undefined, 'http://gateway.example.com', 'http://127.0.0.1:4000']) {
      const publicUrl = parsePublicUrl(raw);
      const links = slackCreateAppLinks(publicUrl);
      assert.equal(slackRedirectUrl(publicUrl), null, String(raw));
      assert.deepEqual([links.redirectUrl, links.createAppUrl], [null, null], String(raw));
      const manifest = manifestOf(links.createWebhookAppUrl);
      assert.equal('redirect_urls' in manifest.oauth_config, false, String(raw));
      assert.equal(manifest.settings.incoming_webhooks.incoming_webhooks_enabled, true);
    }
  });
});
