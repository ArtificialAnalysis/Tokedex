import { commandSchema, publicChildren } from './schema.js';
import type { CommandNode, InputSpec, OptionSpec } from './schema/types.js';
import { commandName } from './command-name.js';

function inputLabel(spec: InputSpec): string {
  if (spec.type.kind === 'boolean') return '';
  if (spec.type.kind === 'field-list') return ' [fields]';
  return ` <${spec.type.kind === 'enum' ? spec.type.values.join('|') : spec.type.kind}>`;
}

export function usage(node: CommandNode, path: readonly string[]): string {
  return [commandName, ...path,
    ...node.arguments.map((spec) => spec.required ? `<${spec.name}>` : `[${spec.name}]`),
    ...(node.children.length ? ['<command>'] : []),
    ...node.options.filter((spec) => spec.required).map((spec) => `--${spec.name}${inputLabel(spec)}`), '[flags]',
  ].join(' ');
}

// Hidden commands are reachable by exact name, so their own help says first that they do not run.
const hiddenNotice = 'Not implemented yet: this hidden command documents a planned interface; running it exits 7 with NOT_IMPLEMENTED.';

export function machineHelp(node: CommandNode, path: readonly string[]): Record<string, unknown> {
  return {
    path, summary: node.summary, description: node.hidden ? `${hiddenNotice} ${node.description}` : node.description, usage: usage(node, path),
    arguments: node.arguments, options: [...node.options, ...commandSchema.globalOptions.map((o) => ({ ...o, inherited: true }))],
    constraints: [...node.constraints, ...commandSchema.globalConstraints], operation: node.operation,
    environment: node.environment, examples: node.examples, related: node.related,
    output: { ...node.output, envelope: commandSchema.successVersion }, errors: commandSchema.errors,
    exitCodes: commandSchema.exitCodes,
    children: publicChildren(node).map((child) => ({ name: child.name, summary: child.summary })),
  };
}

function flagLine(spec: OptionSpec): string {
  return `  ${[...spec.aliases.map((a) => `-${a}`), `--${spec.name}${inputLabel(spec)}`].join(', ')}  ${
    spec.type.kind === 'enum' ? `enum(${spec.type.values.join('|')})` : spec.type.kind}; ${spec.default === null ? 'no default' : `default ${spec.default}`}; ${spec.description}${spec.repeatable ? '; repeatable' : ''}`;
}

export function humanHelp(node: CommandNode, path: readonly string[]): string {
  const blocks = [...(node.hidden ? [hiddenNotice] : []), `${[commandName, ...path].join(' ')} — ${node.summary}`, `Usage:\n  ${usage(node, path)}`, node.description];
  if (node.children.length) blocks.push(`Commands:\n${publicChildren(node).map((c) => `  ${c.name}  ${c.summary}`).join('\n')}`);
  const required = node.options.filter((o) => o.required);
  const optional = node.options.filter((o) => !o.required);
  if (required.length) blocks.push(`Required flags:\n${required.map(flagLine).join('\n')}`);
  if (optional.length) blocks.push(`Optional flags:\n${optional.map(flagLine).join('\n')}`);
  if (node.arguments.length) blocks.push(`Arguments:\n${node.arguments.map((a) => `  ${a.name}${inputLabel(a)}  ${a.description}`).join('\n')}`);
  if (node.constraints.length) blocks.push(`Constraints:\n${node.constraints.map((c) => {
    switch (c.kind) {
      case 'exactlyOne': return `  Exactly one: ${c.options.map((name) => `--${name}`).join(', ')}`;
      case 'atMostOne': return `  At most one: ${c.options.map((name) => `--${name}`).join(', ')}`;
      case 'requires': return `  --${c.option} requires --${c.required}`;
      case 'requiredUnless': return `  --${c.option} required unless ${c.unlessAny.map((name) => `--${name}`).join(' or ')}`;
      case 'requiredWhen': return `  --${c.required} required when --${c.option} is ${c.value}`;
    }
  }).join('\n')}`);
  if (node.output.fields.length) blocks.push(`Output fields (inside data):\n${node.output.fields.map((f) => `  ${f.name}  ${f.type}; ${f.description}`).join('\n')}`);
  blocks.push(`Examples:\n${node.examples.map((e) => `  ${e.command}\n    ${e.description}`).join('\n')}`);
  blocks.push(`Related:\n${node.related.map((r) => `  ${commandName} ${r}`).join('\n')}`);
  blocks.push(`Environment:\n${node.environment.map((e) => `  ${e.name}  ${e.description}`).join('\n')}`);
  blocks.push(`Exit codes:\n  ${commandSchema.exitCodes.map((e) => `${e.code} ${e.meaning}`).join('; ')}`);
  blocks.push(`Global flags:\n${commandSchema.globalOptions.map(flagLine).join('\n')}`);
  return `${blocks.join('\n\n')}\n`;
}
