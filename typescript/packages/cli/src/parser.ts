import { usageError } from './errors.js';
import { commandSchema, optionsFor, publicChildren, publicCommands } from './schema.js';
import type { CommandNode, InputSpec, OptionSpec } from './schema/types.js';

export type ParsedValue = string | number | boolean | readonly string[];
export interface ParsedCommand {
  node: CommandNode;
  path: readonly string[];
  help: boolean;
  values: ReadonlyMap<string, ParsedValue>;
  explicitOptions: ReadonlySet<string>;
  arguments: readonly string[];
}

// Only schema-owned names are ever placed in diagnostics. Rejected input can
// contain misplaced credentials, so even a close match must not echo it.
function suggestion(input: string, names: readonly string[]): string | undefined {
  return names.find((name) => {
    if (input.length > name.length + 2 || input.length < name.length - 2) return false;
    let previous = Array.from({ length: name.length + 1 }, (_, i) => i);
    for (let i = 0; i < input.length; i++) {
      const next = [i + 1];
      for (let j = 0; j < name.length; j++) next.push(Math.min(next[j]! + 1, previous[j + 1]! + 1, previous[j]! + (input[i] === name[j] ? 0 : 1)));
      previous = next;
    }
    return previous[name.length]! <= 2;
  });
}

const usdAmount = /^(0|[1-9]\d{0,8})(?:\.\d{1,9})?$/u;

// What each value kind needs, in the CLI's own words; the rejected value is never shown.
const formats: Readonly<Partial<Record<InputSpec['type']['kind'], string>>> = {
  boolean: 'Use true or false.',
  integer: 'Use a whole number; write a negative one as --name=-3.',
  url: 'Use an absolute URL with its scheme, such as https://gateway.example.test.',
  datetime: 'Use an RFC 3339 date and time with a time zone, such as 2026-11-01T00:00:00Z.',
  json: 'Use one valid JSON value, quoted for your shell.',
  usd: 'Use a positive USD amount with at most 9 decimal places, such as 5.00.',
  'signed-usd': 'Use a non-zero USD amount with at most 9 decimal places; write a negative one as --name=-2.5.',
};

function validValue(spec: InputSpec, raw: string, label = `--${spec.name}`): ParsedValue {
  const bad = () => usageError(`Invalid value for ${label}.`, spec.type.kind === 'enum'
    ? `Choose one of: ${spec.type.values.join(', ')}.`
    : (formats[spec.type.kind] ?? 'Use a non-empty value, as shown in command help.').replace('--name', `--${spec.name}`));
  if (raw === '') throw bad();
  switch (spec.type.kind) {
    case 'boolean':
      if (raw !== 'true' && raw !== 'false') throw bad();
      return raw === 'true';
    case 'enum':
      if (!spec.type.values.includes(raw)) throw bad();
      return raw;
    case 'integer':
      if (!/^-?\d+$/u.test(raw) || !Number.isSafeInteger(Number(raw))) throw bad();
      return Number(raw);
    case 'url':
      try { new URL(raw); } catch { throw bad(); }
      return raw;
    case 'datetime':
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(raw) || !Number.isFinite(Date.parse(raw))) throw bad();
      return raw;
    case 'json':
      try { JSON.parse(raw); } catch { throw bad(); }
      return raw;
    // The gateway's USD decimal grammar, kept as written: never a float round
    // trip. Neither a limit nor an adjustment may be zero.
    case 'usd':
    case 'signed-usd':
      if (!usdAmount.test(spec.type.kind === 'signed-usd' && raw.startsWith('-') ? raw.slice(1) : raw) || /^-?0(?:\.0+)?$/u.test(raw)) throw bad();
      return raw;
    default: return raw;
  }
}

export function parseCommand(argv: readonly string[]): ParsedCommand {
  // Public flags plus those of the command path named so far, so a hidden command's own flags
  // parse once it is named but are never recognized, suggested or consumed anywhere else.
  let knownOptions: readonly OptionSpec[] = [...publicCommands()].flatMap(({ node }) => optionsFor(node));
  const knownFlag = (token: string) => knownOptions.some((option) =>
    [`--${option.name}`, ...option.aliases.map((alias) => `-${alias}`)].includes(token.split('=')[0]!));
  const rawOptions: { name: string; raw: string | true | undefined }[] = [];
  const words: string[] = [];
  const problems: string[] = [];
  let help = false;
  let positionalOnly = false;
  let scanNode = commandSchema.root;
  let scannedArguments = 0;
  // An option left without a value, so a dash-led number after it reads as a flag.
  let wanting: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    const unvalued = wanting; wanting = undefined;
    if (!positionalOnly && unvalued !== undefined && /^-\d/u.test(token)) {
      problems.push(`Flag --${unvalued} needs a value; a value starting with - reads as a flag, so write it as --${unvalued}=<value>.`);
      continue;
    }
    if (!positionalOnly && token === '--') { positionalOnly = true; continue; }
    if (positionalOnly || !token.startsWith('-')) {
      words.push(token);
      const child = scanNode.children.find((entry) => entry.name === token);
      if (child && scannedArguments === 0) { scanNode = child; knownOptions = [...knownOptions, ...child.options]; }
      else if (scannedArguments < scanNode.arguments.length) scannedArguments++;
      continue;
    }
    const equal = token.indexOf('=');
    const name = token.slice(token.startsWith('--') ? 2 : 1, equal < 0 ? undefined : equal);
    const spec = knownOptions.find((o) => token.startsWith('--') ? o.name === name : o.aliases.includes(name));
    if (!spec) {
      const match = suggestion(name, [...new Set(knownOptions.map((o) => o.name))]);
      problems.push(`Unknown flag.${match ? ` Did you mean --${match}?` : ''}`);
      continue;
    }
    let raw: string | true | undefined = equal < 0 ? undefined : token.slice(equal + 1);
    if (raw === undefined) {
      const next = argv[i + 1];
      if (spec.type.kind === 'boolean') raw = 'true';
      else if (spec.type.kind === 'field-list') {
        // Required positionals and child paths take priority over optional
        // fields. --json=fields is unambiguous while an argument is outstanding.
        const needsArgument = scanNode.arguments.slice(scannedArguments).some((argument) => argument.required);
        if (next && !next.startsWith('-') && !needsArgument && !scanNode.children.some((child) => child.name.startsWith(next))) raw = argv[++i];
        else raw = true;
      } else if (next !== undefined && (!next.startsWith('-') ||
        (spec.name === 'input' && next === '-') ||
        ((spec.type.kind === 'integer' || spec.type.kind === 'signed-usd') && /^-\d/u.test(next)) ||
        (spec.name === 'jq' && !knownFlag(next)) ||
        // A base64url cursor may start with a dash; other options keep dash-led tokens as flags,
        // except an integer or signed USD amount whose dash is followed by a digit.
        (spec.name === 'cursor' && next !== '--' && !knownFlag(next)))) raw = argv[++i];
    }
    if (raw === undefined) wanting = spec.name;
    rawOptions.push({ name: spec.name, raw });
    // Only recognized options request help: aliases resolve through the schema,
    // consumed values and tokens after -- never reach this branch as options.
    // --version is answered like help, before any command input is validated.
    if ((spec.name === 'help' || spec.name === 'version') && spec.type.kind === 'boolean' && raw === 'true') help = true;
  }
  let node = commandSchema.root;
  const path: string[] = [];
  const positionals: string[] = [];
  for (const word of words) {
    const child = node.children.find((entry) => entry.name === word);
    if (child && positionals.length === 0) { node = child; path.push(word); }
    else if (node.arguments.length > positionals.length) positionals.push(word);
    else {
      const match = suggestion(word, publicChildren(node).map((entry) => entry.name));
      problems.push(`Unknown command or extra argument.${match ? ` Did you mean ${match}?` : ''}`);
      // Help for an incomplete word path belongs to its deepest known parent.
      break;
    }
  }
  const specs = optionsFor(node);
  const values = new Map<string, ParsedValue>();
  for (const { name, raw } of rawOptions) {
    const spec = specs.find((entry) => entry.name === name);
    if (help && !['json', 'jq', 'help', 'version'].includes(name)) continue;
    if (!spec) { problems.push(`Flag --${name} is not available for this command.`); continue; }
    if (values.has(name) && !spec.repeatable) { problems.push(`Flag --${spec.name} may not be repeated.`); continue; }
    if (raw === undefined) { problems.push(`Flag --${spec.name} needs a value.`); continue; }
    if (help && spec.name === 'help') { values.set('help', true); continue; }
    const value = raw === true ? true : validValue(spec, raw);
    if (spec.repeatable) {
      const previous = values.get(name);
      values.set(name, [...(Array.isArray(previous) ? previous as string[] : []), String(value)]);
    } else values.set(name, value);
  }
  const explicitOptions = new Set(values.keys());
  if (!help && problems.length) throw usageError(problems[0]!);
  // Required inputs and command validation are deliberately deferred until
  // AFTER help resolution, with no environment, profile, file or stdin access.
  if (!help && node.operation !== null) {
    for (const spec of specs) if (spec.required && !values.has(spec.name)) throw usageError(`Missing required flag --${spec.name}.`);
    for (let i = 0; i < node.arguments.length; i++) {
      const spec = node.arguments[i]!;
      const raw = positionals[i];
      if (raw === undefined && spec.required) throw usageError(`Missing required argument ${spec.name}.`);
      if (raw !== undefined) validValue(spec, raw, `argument ${spec.name}`);
    }
    for (const spec of specs) if (!values.has(spec.name) && spec.default !== null) values.set(spec.name, spec.default);
  }
  const present = (name: string) => values.has(name) && values.get(name) !== false;
  for (const constraint of [...(help ? [] : node.constraints), ...commandSchema.globalConstraints]) {
    switch (constraint.kind) {
      case 'exactlyOne':
      case 'atMostOne': {
        const count = constraint.options.filter(present).length;
        if (count > 1 || (constraint.kind === 'exactlyOne' && count !== 1)) throw usageError(
          `Choose ${constraint.kind === 'exactlyOne' ? 'exactly' : 'at most'} one of: ${constraint.options.map((name) => `--${name}`).join(', ')}.`);
        break;
      }
      case 'requires':
        if (present(constraint.option) && !present(constraint.required)) throw usageError(`--${constraint.option} requires --${constraint.required}.`);
        break;
      case 'requiredUnless':
        if (!present(constraint.option) && !constraint.unlessAny.some(present)) throw usageError(`--${constraint.option} is required unless ${constraint.unlessAny.map((name) => `--${name}`).join(' or ')} is supplied.`);
        break;
      case 'requiredWhen':
        if (values.get(constraint.option) === constraint.value && !present(constraint.required)) throw usageError(`--${constraint.required} is required for this --${constraint.option}.`);
        break;
    }
  }
  return { node, path, help: help || node.operation === null, values, explicitOptions, arguments: positionals };
}
