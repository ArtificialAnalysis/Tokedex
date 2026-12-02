import { spawn } from 'node:child_process';
import { bearerConnection } from './http.js';
import { inspectBearer } from './auth-status.js';
import { CliError } from './errors.js';
import { maskOutput } from './output-mask.js';
import type { Environment } from './connection.js';
import type { ParsedCommand } from './parser.js';

export async function openDashboard(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const connection = bearerConnection(parsed, env);
  const page = parsed.arguments[0] ?? 'index';
  // Page is an enum from the actual root-mounted static dashboard, never a URL.
  const url = new URL(page === 'index' ? '/' : `/${page}/`, connection.source.origin).href;
  // Mask returned dynamic data before main selects fields or invokes jq. Keep
  // the actual navigation URL separate from its deliberately lossy public view.
  const output = (opened: boolean) => maskOutput({ url, opened }, [connection.token]) as Record<string, unknown>;
  if (parsed.values.get('dry-run')) return output(false);
  await inspectBearer(connection);
  return output(await openBrowser(url, env, parsed.values.get('no-browser') === true || parsed.values.has('json')));
}

/** Open only a caller-constructed public dashboard URL; never transfer a credential. */
export async function openBrowser(url: string, env: Environment, disabled = false): Promise<boolean> {
  // Windows deliberately prints only: Explorer's exit status does not reliably
  // report browser launch success. Authentication and JSON remain unchanged.
  if (process.platform === 'win32' || disabled ||
    (process.platform !== 'darwin' && !env.DISPLAY && !env.WAYLAND_DISPLAY)) {
    return false;
  }
  // No shell, URL credentials or login token transfer to the browser. Its own
  // dashboard login remains independent of the CLI's bearer identity.
  const browserEnvironment = Object.fromEntries(['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'DISPLAY',
    'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'].flatMap((key) => env[key] === undefined ? [] : [[key, env[key]]]));
  const program = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const opened = await new Promise<boolean>((resolve, reject) => {
    const child = spawn(program, [url], { env: browserEnvironment, stdio: 'ignore' });
    child.on('error', (error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? resolve(false)
      : reject(new CliError(7, 'BROWSER_FAILED', 'Unable to start the browser opener.', 'Use --no-browser to print the dashboard URL.')));
    child.on('close', (code) => code === 0 ? resolve(true)
      : reject(new CliError(7, 'BROWSER_FAILED', 'The browser opener failed.', 'Use --no-browser to print the dashboard URL.')));
  });
  return opened;
}
