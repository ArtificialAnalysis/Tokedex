import { ADMIN_COMMANDS, commandLines } from './admin-cli/commands.js';
import { MASTER_KEY_ENV } from './control-plane/master-key-provisioning.js';

export function printHelp(): void {
  console.log(
    [
      'tokedex-gateway — self-hostable, OpenAI-compatible LLM gateway',
      '',
      'Usage:',
      '  tokedex-gateway                      Init wizard (first run) then start the server',
      '  tokedex-gateway --quickstart         Start locally with a master key from .env or the environment',
      '  tokedex-gateway --config <path>      Start from a declarative config (read-only, no control plane)',
      '',
      'Administration of this machine\'s state (each answers --help, --help --json, --json[=fields],',
      'and --dry-run on every write):',
      ...commandLines(ADMIN_COMMANDS),
      '',
      'Options:',
      // Name the mint paths, never a flag or field that would take the key itself.
      '  -c, --config <path>   Path to a gateway config file. A YAML/JSON file with',
      '                        schemaVersion: compiled-gateway-config.v2 serves the installed',
      '                        reviewed catalogue (docs: gateway run modes).',
      '                        It must carry server.masterKeyVerifier — the one-way',
      '                        verifier of the master key',
      '                        (hmac1:v1:…), never the key itself. Copy it from a wizard-written',
      '                        store, or compute it with computeMasterKeyVerifier from',
      '                        @tokedex/gateway (docs/hardening.md, "Master key").',
      '  -h, --help            Show this help',
      '  --quickstart          Skip the wizard. On a fresh install with no master key, generate',
      '                        one in the current directory’s .env. Provider keys are optional.',
      '',
      'Environment:',
      // Documented HERE because the failure it prevents is a first run in a
      // container: without a terminal there is nobody to show a generated master
      // key to, and the key is stored as a verifier, so it cannot be recovered.
      `  ${MASTER_KEY_ENV}  Master key to use on first run, and by \`tokedex-gateway master-key rotate\`. REQUIRED`,
      '                        when there is no terminal (Docker/CI); on a terminal one is generated',
      '                        and shown once. At least 32 characters.',
      '  TOKEDEX_DATABASE_URL, TOKEDEX_REDIS_URL',
      '                        Shared state backends for a multi-replica self-host (docs/self-host.md).',
      '                        Unset, the gateway keeps its state in local files.',
    ].join('\n')
  );
}
