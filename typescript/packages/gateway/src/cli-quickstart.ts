import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { MASTER_KEY_ENV } from './control-plane/master-key-provisioning.js';

const ENV_FILE = '.env';

/** Load local settings with the same precedence as Compose. */
export function loadQuickstartEnv(): void {
  const supplied = process.env[MASTER_KEY_ENV]?.trim();
  const contents = readEnvFile();
  if (contents !== undefined) {
    for (const [name, value] of Object.entries(parseEnv(contents))) {
      if (process.env[name] === undefined || (name === MASTER_KEY_ENV && !supplied)) {
        process.env[name] = value;
      }
    }
  }
}

function readEnvFile(): string | undefined {
  try {
    return readFileSync(ENV_FILE, 'utf8');
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

const CLIPBOARD_COMMANDS = [
  ['pbcopy'],
  ['wl-copy'],
  ['xclip', '-selection', 'clipboard'],
  ['xsel', '--clipboard', '--input'],
  ['clip.exe'],
] as const;

/** Put the key on the system clipboard with the first tool that accepts it. */
export function copyToClipboard(key: string): boolean {
  return CLIPBOARD_COMMANDS.some(([command, ...args]) =>
    spawnSync(command, args, { input: key, stdio: ['pipe', 'ignore', 'ignore'], timeout: 2_000 }).status === 0,
  );
}

/** Display the ready gateway's key using the entry point's output policy. */
export function announceQuickstart(url: string | undefined, key: string, options: {
  keyLocation: string;
  showKey?: boolean;
  copyKey?: boolean;
}): void {
  const copied = options.copyKey !== false && copyToClipboard(key);
  const location = options.keyLocation;
  const intro = url === undefined ? 'Gateway is ready.' : `Gateway is up at ${url}.`;
  const next = 'Follow the Quick start on Home after signing in.';
  if ((options.showKey ?? process.stdout.isTTY) && !process.env.CI) {
    const clipboard = copied ? ', which is also on your clipboard' : '';
    console.log(`${intro} Sign in with this master key${clipboard}:\n\n    ${key}\n\nFind it as ${location}. ${next}`);
  } else {
    const signIn = copied ? `The master key is on your clipboard (${location}).` : `Sign in with ${location}.`;
    console.log(`${intro} ${signIn} ${next}`);
  }
}

/** Announce a gateway that does not save its master key, without printing the key. */
export function announceUnsavedMasterKey(url: string | undefined): void {
  const intro = url === undefined ? 'Gateway is ready.' : `Gateway is up at ${url}.`;
  console.log(`${intro} Sign in with your account or the master key; the gateway does not save the key on disk. Follow the Quick start on Home after signing in.`);
}
