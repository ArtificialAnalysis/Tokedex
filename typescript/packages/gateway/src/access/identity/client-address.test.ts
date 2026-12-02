// Client addresses for the sign-in limit: trusted proxies, the right-most
// untrusted hop, and IPv6 buckets of a /64 (ipv6-64-bucketing).

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { GatewayError } from '@tokedex/engine';
import { addressBuckets, addressPrefix, clientAddress, isPrivateOrLoopback, normalizeAddress, parseTrustedProxies } from './client-address.js';

describe('client address: TOKEDEX_TRUSTED_PROXIES', () => {
  it('parses addresses and CIDR ranges, comma or space separated', () => {
    const trusted = parseTrustedProxies('10.0.0.0/8, 192.168.1.1  fd00::/8,::1');
    assert.equal(trusted.empty, false);
    for (const inside of ['10.1.2.3', '192.168.1.1', 'fd12::1', '::1', '::ffff:10.9.9.9']) assert.equal(trusted.contains(inside), true, inside);
    for (const outside of ['11.0.0.1', '192.168.1.2', 'fe80::1', '203.0.113.7']) assert.equal(trusted.contains(outside), false, outside);
    assert.equal(parseTrustedProxies(undefined).empty, true);
    assert.equal(parseTrustedProxies(' ').empty, true);
  });

  it('refuses the boot on an entry that is not an address or range', () => {
    for (const bad of ['proxy.internal', '10.0.0.0/33', '10.0.0.0/x', 'fd00::/129', '300.0.0.1']) {
      assert.throws(() => parseTrustedProxies(bad), (error: unknown) => error instanceof GatewayError && /TOKEDEX_TRUSTED_PROXIES/.test(error.message), bad);
    }
  });
});

describe('client address: resolution', () => {
  const trusted = parseTrustedProxies('10.0.0.0/8');

  it('is the socket peer unless the peer is a trusted proxy', () => {
    assert.equal(clientAddress('203.0.113.7', '198.51.100.1', trusted), '203.0.113.7', 'an untrusted peer cannot claim another address');
    assert.equal(clientAddress('203.0.113.7', undefined, parseTrustedProxies('')), '203.0.113.7');
    assert.equal(clientAddress('::ffff:203.0.113.7', undefined, trusted), '203.0.113.7');
    assert.equal(clientAddress(undefined, '198.51.100.1', trusted), undefined);
  });

  it('takes the right-most hop that is not a trusted proxy', () => {
    // The client prepended a forged hop; the proxies appended the real one.
    assert.equal(clientAddress('10.0.0.2', '6.6.6.6, 198.51.100.1, 10.0.0.1', trusted), '198.51.100.1');
    assert.equal(clientAddress('10.0.0.2', '10.0.0.9, 10.0.0.1', trusted), '10.0.0.9', 'every hop trusted: the left-most is the nearest to the client');
    assert.equal(clientAddress('10.0.0.2', 'garbage, 10.0.0.1', trusted), '10.0.0.1', 'an unreadable hop ends what can be believed');
    assert.equal(clientAddress('10.0.0.2', undefined, trusted), '10.0.0.2');
  });

  it('knows a private or loopback peer', () => {
    for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '172.17.0.1', '10.0.0.1', '192.168.65.1', 'fd00::1', 'fe80::1%eth0']) assert.equal(isPrivateOrLoopback(peer), true, peer);
    for (const peer of ['203.0.113.7', '2001:db8::1', '8.8.8.8']) assert.equal(isPrivateOrLoopback(peer), false, peer);
  });

  it('normalizes brackets, zones and IPv4 mapping', () => {
    assert.equal(normalizeAddress('[2001:DB8::1]'), '2001:db8::1');
    assert.equal(normalizeAddress('fe80::1%eth0'), 'fe80::1');
    assert.equal(normalizeAddress('::FFFF:192.0.2.1'), '192.0.2.1');
    assert.equal(normalizeAddress('not an address'), undefined);
  });
});

describe('client address: ipv6-64-bucketing', () => {
  it('puts every address of one /64 in one bucket, and keeps IPv4 addresses apart', () => {
    const bucket = addressBuckets('2001:db8:1:2::1')[0];
    for (const sibling of ['2001:db8:1:2:ffff:ffff:ffff:ffff', '2001:0db8:0001:0002:0:0:0:abcd', '[2001:db8:1:2::9]']) assert.equal(addressBuckets(sibling)[0], bucket, sibling);
    assert.equal(bucket, '2001:db8:1:2::/64');
    assert.notEqual(addressBuckets('2001:db8:1:3::1')[0], bucket);
    assert.equal(addressBuckets('::1')[0], '0:0:0:0::/64');
    assert.equal(addressBuckets('::ffff:1.2.3.4')[0], '1.2.3.4', 'a mapped IPv4 address is that IPv4 address');
    assert.notEqual(addressBuckets('198.51.100.1')[0], addressBuckets('198.51.100.2')[0]);
  });

  it('names the coarser buckets a throttle under pressure falls back to', () => {
    assert.deepEqual(addressBuckets('2001:db8:1:2::1'), ['2001:db8:1:2::/64', '2001:db8:1::/48', '2001:db8::/32']);
    assert.deepEqual(addressBuckets('198.51.100.77'), ['198.51.100.77', '198.51.100.0/24', '198.51.0.0/16']);
    assert.deepEqual(addressBuckets('::ffff:1.2.3.4'), ['1.2.3.4', '1.2.3.0/24', '1.2.0.0/16']);
  });

  it('shows the session list a /24 or /48, never the address', () => {
    assert.equal(addressPrefix('198.51.100.77'), '198.51.100.0/24');
    assert.equal(addressPrefix('2001:db8:1:2::1'), '2001:db8:1::/48');
    assert.equal(addressPrefix(undefined), null);
  });
});
