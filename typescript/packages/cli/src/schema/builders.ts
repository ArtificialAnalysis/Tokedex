import type { ValueType, OptionSpec, OutputField, ConstraintSpec, HttpDependencies, CommandNode } from './types.js';
import { commandName } from '../command-name.js';

export const option = (name: string, description: string, kind: ValueType['kind'] = 'string', required = false): OptionSpec => ({
  name, description, type: kind === 'enum' ? { kind, values: [] } : { kind }, required,
  aliases: [], repeatable: false, default: kind === 'boolean' ? false : null,
});

export const enumeration = (name: string, description: string, values: readonly string[], required = false): OptionSpec => ({
  ...option(name, description, 'string', required), type: { kind: 'enum', values },
});

export const field = (name: string, type: string, description: string): OutputField => ({ name, type, description, sensitive: false });

const environment = [
  { name: 'TOKEDEX_HOST', description: 'Gateway address; --host takes precedence' },
  { name: 'TOKEDEX_PROFILE', description: 'Profile name; --profile takes precedence' },
  { name: 'TOKEDEX_TOKEN', description: 'Token for this run only, such as an admin key; requires --host or TOKEDEX_HOST; never printed, and saved only by auth login' },
  { name: 'TOKEDEX_TIMEOUT', description: 'Seconds each gateway request may take, 1-600; --timeout takes precedence' },
  { name: 'XDG_CONFIG_HOME', description: 'Existing absolute directory whose tokedex/ folder holds saved profiles; unset, $HOME/.config is used (HOME must exist)' },
  { name: 'HTTP_PROXY', description: 'Always honored for HTTP and as HTTPS fallback without Node proxy opt-in; lowercase http_proxy takes precedence' },
  { name: 'HTTPS_PROXY', description: 'Always honored for HTTPS regardless of NODE_USE_ENV_PROXY or NODE_OPTIONS; lowercase https_proxy takes precedence' },
  { name: 'NO_PROXY', description: 'Direct-host exclusions for CLI transport, independent of Node proxy opt-in; lowercase no_proxy takes precedence' },
];

export const globalOptions: readonly OptionSpec[] = [
  { ...option('help', 'Show help; runs nothing', 'boolean'), aliases: ['h'] },
  option('version', 'Print the CLI version; reads no profile, credential or host', 'boolean'),
  { ...option('host', 'Gateway address: an HTTPS origin, or HTTP on localhost, 127.0.0.1 or [::1]', 'url'), environment: 'TOKEDEX_HOST' },
  { ...option('profile', 'Profile: 1-64 lowercase ASCII letters, digits, dots, underscores or hyphens; start with a letter or digit'), default: 'default', environment: 'TOKEDEX_PROFILE' },
  option('json', 'Print versioned JSON; optionally keep only these comma-separated fields of data', 'field-list'),
  option('jq', 'Filter the masked JSON with your installed jq; requires --json. A command that is not a read checks that the filter compiles before it sends anything. A filter that fails after a write exits 1 with CHANGE_APPLIED_JQ_FAILED and the unfiltered JSON on stdout: the change was applied. Under --dry-run the same failure is PREVIEW_JQ_FAILED, with nothing applied'),
  option('dry-run', 'Show what a write would send without sending it; reads still run', 'boolean'),
  { ...option('timeout', 'Seconds each gateway request may take, 1-600; default 3 for a read and 15 for a write; a command that needs longer keeps its own', 'integer'), environment: 'TOKEDEX_TIMEOUT' },
];

export const globalConstraints: readonly ConstraintSpec[] = [{ kind: 'requires', option: 'jq', required: 'json' }];

export const fixedHttp = (...routes: string[]): HttpDependencies => ({ kind: 'fixed', routes });

export const noHttp: HttpDependencies = { kind: 'none' };

export function command(path: string, summary: string, options: readonly OptionSpec[] = [],
  extra: Partial<CommandNode> = {}): CommandNode {
  return {
    name: path.split(' ').at(-1)!, summary,
    description: 'Runtime execution is not implemented yet; this command documents the planned interface.',
    arguments: [], options, constraints: [], environment,
    examples: [
      { command: `${commandName} ${path} --help`, description: 'Inspect flags and safety requirements' },
      { command: `${commandName} ${path} --help --json`, description: 'Inspect machine-readable help without execution' },
    ],
    related: ['schema --json', 'auth status --help'],
    operation: { id: path.replaceAll(' ', '.'), effect: 'read', target: 'http', availability: 'not-implemented', http: noHttp },
    // Route-owned public output projections will be added with runtime implementations.
    output: { version: 1, fields: [] }, children: [], ...extra,
  };
}

export function namespace(path: string, summary: string, children: readonly CommandNode[], extra: Partial<CommandNode> = {}): CommandNode {
  return command(path, summary, [], { operation: null, children, ...extra });
}

export const id = () => option('id', 'Public resource id; never a credential', 'string', true);

export const name = () => option('name', 'Display name', 'string', true);

export const catalogueOperation = (path: string, effect: 'read' | 'write', route: string): CommandNode['operation'] => ({
  id: path.replaceAll(' ', '.'), effect, target: 'http', availability: 'implemented', http: fixedHttp(route),
});

export const example = (path: string, args: string, description: string) => [{ command: `${commandName} ${path} ${args}`, description }];

export const describedNamespace = (path: string, summary: string, description: string, children: readonly CommandNode[]) =>
  namespace(path, summary, children, { description });

export const alertAdmin = 'session-only: the gateway serves it only to an interactive dashboard sign-in holding install-wide settings.manage, spend.read and budgets.read, and most changes also need a recent sign-in (step-up)';

export const sessionOnly = (path: string, summary: string, route: string,
  description = `Unavailable to this bearer-only CLI: ${route} is ${alertAdmin}. Use the gateway dashboard. --dry-run also refuses: there is no reachable change to preview. No request is sent and no credential, profile or file is read. Destinations and Slack secrets are never accepted as command input.`) => command(path, summary, route.includes('/:') ? [id()] : [], {
  description,
  operation: { id: path.replaceAll(' ', '.'), effect: route.startsWith('GET ') ? 'read' : 'write', target: 'http', availability: 'session-only', http: fixedHttp(route) },
});
