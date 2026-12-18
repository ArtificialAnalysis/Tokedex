import { homedir } from 'node:os';
import type { EnvSource } from '@tokedex/engine';
import { ADMIN_COMMANDS, commandLines } from './admin-cli/commands.js';
import { gatewayAdminLauncher } from './admin-cli/launcher.js';
import { formatTerminalHelp, resolveTerminalStyle, type TerminalStyle } from './cli-terminal.js';
import { MASTER_KEY_ENV } from './control-plane/master-key-provisioning.js';

// The image holds no docs, so help names them where a reader can open them.
const DOCS = 'https://github.com/ArtificialAnalysis/Tokedex/blob/main';

export function printHelp(): void {
  const env = process.env;
  console.log(formatGatewayHelp(env, resolveTerminalStyle({ stdout: process.stdout, env }, homedir())));
}

export function formatGatewayHelp(env: EnvSource, style?: TerminalStyle): string {
  const launcher = style === undefined ? undefined : gatewayAdminLauncher(env);
  const command = launcher?.command ?? 'tokedex-gateway';
  const lines = [
      'tokedex-gateway — self-hostable, OpenAI-compatible LLM gateway',
      '',
      'Usage:',
      `  ${command}                      Init wizard (first run) then start the server`,
      `  ${command} --local              Start locally without reading .env, displaying or copying the key`,
      `  ${command} --quickstart         Start locally with a master key from .env or the environment`,
      `  ${command} --config <path>      Start from a declarative config (read-only, no control plane)`,
      '',
      'Administration of this machine\'s state:',
      'Each command accepts --help, --help --json, and --json[=fields]. Writes also accept --dry-run.',
      ...commandLines(ADMIN_COMMANDS, style !== undefined, command),
      '',
      'Options:',
      // Name the mint paths, never a flag or field that would take the key itself.
      '  -c, --config <path>   Path to a gateway config file. A YAML/JSON file with',
      '                        schemaVersion: compiled-gateway-config.v2 serves the installed',
      '                        reviewed catalogue. It must carry server.masterKeyVerifier:',
      '                        the one-way verifier of the master key (hmac1:v1:…),',
      '                        never the key itself. Copy it from a wizard-written',
      '                        store or use computeMasterKeyVerifier from the local',
      '                        embedding artifact. See',
      `                        ${DOCS}/typescript/packages/gateway/README.md#declarative-configuration`,
      `                        and ${DOCS}/docs/hardening.md#master-key`,
      '  -h, --help            Show this help',
      '  --quickstart          Skip the wizard. On a fresh install with no master key, generate',
      '                        one in the gateway state directory. Provider keys are optional.',
      '',
      'Environment:',
      // Documented HERE because the failure it prevents is a first run in a
      // container: without a terminal there is nobody to show a generated master
      // key to, and the key is stored as a verifier, so it cannot be recovered.
      `  ${MASTER_KEY_ENV}  Master key to use on first run, and by \`tokedex-gateway master-key rotate\`. REQUIRED`,
      '                        when there is no terminal (Docker/CI); on a terminal one is generated',
      '                        and shown once. At least 32 characters.',
      '  TOKEDEX_DATABASE_URL, TOKEDEX_REDIS_URL',
      '                        Shared state backends for a multi-replica self-host:',
      `                        ${DOCS}/docs/self-host.md`,
      '                        Unset, the gateway keeps its state in local files.',
    ];
  return style === undefined || launcher === undefined ? lines.join('\n') : formatTerminalHelp(style, lines[0]!, [
    `Read-only diagnostic:\n  ${launcher.command} catalogue status --json`,
    ...lines.slice(2).join('\n').split('\n\n'),
  ]);
}
