import { existsSync } from 'node:fs';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export function quoteLauncherArgument(value: string): string {
  return /^[A-Za-z0-9_./-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/** Commands printed by startup and local administration use the same launcher. */
export function gatewayAdminLauncher(env: Readonly<Record<string, string | undefined>>, launchArgs: readonly string[] = process.argv):
  { label: string; command: string; stop: string; restart: string; access?: string; envNote?: string; restartNote?: string } {
  const stop = 'Stop the gateway before running the write command.';
  const entrypoint = basename(launchArgs[1] ?? '');
  if (env['KUBERNETES_SERVICE_HOST'] !== undefined) return {
    label: 'Kubernetes, inside the gateway container',
    command: 'node /app/dist/cli.js',
    restart: 'helm upgrade tokedex ./helm/tokedex -n tokedex -f "$values" --wait --timeout 10m',
    restartNote: 'On the Kubernetes host, undo the maintenance command swap before restoring the release with the values file used for recovery.',
    access: 'If the pod is restarting, open the maintenance container from the Recover dashboard access guide.',
    stop: 'Run the write command in the maintenance container with the gateway stopped.',
  };
  if (entrypoint === 'container-entrypoint.js') return {
    label: 'Docker Compose, from the Compose project directory',
    command: 'docker compose run --rm --no-deps gateway',
    restart: 'docker compose start gateway',
    stop,
  };

  const sourceSettings = '--env-file-if-exists=.env';
  const envNote = '.env is optional when startup used the default store or selected the store in the shell. Use the same settings as startup.';
  const usesDotEnv = launchArgs.includes('--quickstart') || process.execArgv.includes(sourceSettings);
  if (entrypoint === 'tokedex-gateway') {
    const bin = usesDotEnv && existsSync('.env') ? `node ${sourceSettings} "$(command -v tokedex-gateway)"` : 'tokedex-gateway';
    return { label: 'Node package', command: bin, restart: bin, stop };
  }
  const label = usesDotEnv ? 'Node source, from the repository root' : 'Node, from the launch directory';
  // The workspace and unbundled package keep the CLI above admin-cli/. The
  // distributed single-file layout keeps it beside the bundled module.
  const entry = [new URL('../cli.js', import.meta.url), new URL('./cli.js', import.meta.url), new URL('../../dist/cli.js', import.meta.url)]
    .find((candidate) => existsSync(candidate));
  if (entry === undefined) return { label, command: 'tokedex-gateway', restart: 'tokedex-gateway', stop };
  const cli = fileURLToPath(entry);
  const fromHere = relative(process.cwd(), cli);
  const path = isAbsolute(fromHere) || fromHere.startsWith(`..${sep}`) || fromHere.startsWith('-') ? cli : fromHere;
  const command = `node${usesDotEnv ? ` ${sourceSettings}` : ''} ${quoteLauncherArgument(path)}`;
  return { label, command, stop, restart: usesDotEnv ? 'npm start' : command, ...(usesDotEnv ? { envNote } : {}) };
}
