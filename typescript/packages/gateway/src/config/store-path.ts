import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { GatewayError } from '@tokedex/engine';

/**
 * An empty or relative HOME would resolve the store, events key and verifier root
 * under the working directory. Check absoluteness, not just non-emptiness.
 * This throws so every dependent must handle an unusable default custody path.
 */
export function defaultStorePath(): string {
  const home = homedir();
  if (!isAbsolute(home)) {
    throw new GatewayError(
      'Configuration',
      `Cannot resolve the default store path: the home directory is ${home === '' ? 'empty' : `not absolute (${home})`}. ` +
        'Pass an explicit store path — refusing to resolve a file of plaintext credentials relative to the current directory.'
    );
  }
  return join(home, '.tokedex', 'config.json');
}
