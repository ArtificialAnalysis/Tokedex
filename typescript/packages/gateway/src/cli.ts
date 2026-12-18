#!/usr/bin/env node
// Parse commands and answer help before loading serving authority or state backends.
import { parseArgs } from 'node:util';
import { GatewayError } from '@tokedex/engine';
import { formatDeclarativeSpendAlertsNotice, formatStartupFailure } from './cli-output.js';
import { printHelp } from './cli-help.js';
import { ADMIN_VERBS } from './admin-cli/commands.js';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const first = argv[0];

  // Every administration verb is dispatched off `argv[0]` here, before option
  // parsing and before any mode, and answers its own help and --dry-run
  // before it loads an operation or opens a backend.
  if (first !== undefined && ADMIN_VERBS.has(first)) {
    const { runAdministration } = await import('./admin-cli/run.js');
    process.exitCode = await runAdministration(argv, { env: process.env, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr });
    return;
  }

  // `--help --json` is the command table as machine-readable help.
  const help = argv.some((token) => token === '--help' || token === '-h');
  if (help && argv.some((token) => token === '--json')) {
    const { runAdministration } = await import('./admin-cli/run.js');
    process.exitCode = await runAdministration(['--help', '--json'], { env: process.env, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr });
    return;
  }

  // Every known command is dispatched off `argv[0]` ABOVE, so ANY positional
  // surviving to here is by construction a command this binary does not have.
  // A leading one is answered before option parsing, so its own flags are
  // never reported in place of the command.
  if (first !== undefined && !first.startsWith('-')) {
    if (help) {
      printHelp();
      return;
    }
    throw unknownCommand(first);
  }
  const { values, positionals } = parseArgs({
    options: {
      config: { type: 'string', short: 'c' },
      help: { type: 'boolean', short: 'h' },
      quickstart: { type: 'boolean' },
      local: { type: 'boolean' },
    },
    allowPositionals: true,
  });

  if (values.help === true) {
    printHelp();
    return;
  }

  // A STRAY POSITIONAL IS NOT A MODE. It used to reach one twice over: an
  // unrecognised verb fell all the way through to `runStoreMode()`, which on an
  // existing install boots a server the operator did not ask for (and on a busy
  // box, an EADDRINUSE naming neither the typo nor the server) — and on a FRESH
  // machine starts the init wizard, i.e. a typo'd `master-key rotate` begins
  // creating a new install.
  //
  // THE GUARD RUNS BEFORE `--config`, and only AFTER help. `typo --config
  // gateway.yaml` used to boot the declarative server and never mention the typo
  // at all, which is the same defect wearing the other mode: an operator who
  // asked for one thing and silently got another. A leading token this binary
  // does not recognise is a mistake in any mode, so it is named in every mode.
  //
  // Help keeps its precedence deliberately. Someone typing `bogus --help` is
  // ASKING WHAT THE COMMANDS ARE — answering with an error that tells them to run
  // `--help`, which they just ran, is the one response that helps least.
  //
  // What survives here is therefore FLAG-LED or EMPTY argv, which is exactly what
  // declarative mode and store mode have always been.
  if (positionals.length > 0) throw unknownCommand(positionals[0] ?? '');

  if (values.local && (values.quickstart || values.config !== undefined)) {
    throw new GatewayError('BadRequest', '--local cannot be combined with --quickstart or --config');
  }
  if (values.config !== undefined) {
    if (values.quickstart === true) throw new GatewayError('BadRequest', '--quickstart and --config cannot be used together');
    // Declarative mode: data plane only, no control plane and no user management.
    const { loadDeclarativeConfig } = await import('./config/load.js');
    const { startCompiledConfigServer } = await import('./compiled/config-server.js');
    const declarative = await loadDeclarativeConfig(values.config);
    const server = await startCompiledConfigServer(declarative.file, { baseEnv: process.env });
    console.log(`tokedex-gateway listening on http://${hostForUrl(server.host)}:${server.port} (reviewed catalogue, declarative config, read-only)`);
    const alertsNotice = formatDeclarativeSpendAlertsNotice(process.env);
    if (alertsNotice !== undefined) console.warn(alertsNotice);
    return;
  }

  await (await import('./cli-runtime.js')).runStoreMode(values.local ? 'local' : values.quickstart ? 'quickstart' : 'wizard');
}

function unknownCommand(command: string): GatewayError {
  return new GatewayError(
    'BadRequest',
    `unknown command "${command}". Known commands: ${[...ADMIN_VERBS].join(', ')} — see ` +
      '`tokedex-gateway --help`. Run the gateway with no arguments to start the server.'
  );
}

// The declarative path binds ALL interfaces, so `server.host` is the real
// wildcard address (`::` on IPv6 hosts, else `0.0.0.0`) — printed honestly
// instead of a hardcoded `localhost`. Wrap an IPv6 literal in brackets so the
// banner URL stays well-formed (`::` → `[::]`); IPv4 / hostnames pass through.
function hostForUrl(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}

main().catch((err: unknown) => {
  console.error(formatStartupFailure(err));
  process.exit(1);
});
