import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// What the self-host compose profile keeps across a recreated container. The
// default spill directory is in the state directory, which is otherwise the
// container's own filesystem.

const read = (path: string) => readFileSync(fileURLToPath(new URL(`../../../../../${path}`, import.meta.url)), 'utf8');

describe('self-host compose profile', () => {
  it('keeps unwritten spend on a volume every replica mounts, created in the image so the gateway can write it', () => {
    const compose = read('compose.self-host.yaml');
    const gateway = compose.slice(compose.indexOf('\n  gateway:'));
    assert.match(gateway, /\n {6}- spend-unwritten:\/home\/node\/\.tokedex\/state\/spend-unwritten\n/);
    assert.doesNotMatch(gateway, /TOKEDEX_SPEND_SPILL_DIR/, 'the volume sits at the default directory');
    assert.match(compose, /\nvolumes:\n(?: {2}\S+:\n)* {2}spend-unwritten:\n/);
    const dockerfile = read('docker/gateway.Dockerfile');
    assert.match(dockerfile, /install -d -m 0700 \/home\/node\/\.tokedex\/state \/home\/node\/\.tokedex\/state\/spend-unwritten/, 'the mount point exists in the image, so the volume starts out the gateway\'s');
    assert.ok(dockerfile.indexOf('spend-unwritten') < dockerfile.indexOf('chown -R node:node /home/node'), 'created before /home/node is handed to node');
  });
});
