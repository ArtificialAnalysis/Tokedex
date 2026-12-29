// Encoders shared by the two Responses egress directions.
//
// Deliberately not shared: `reasoningToWire`. The public variant also emits
// `budget_tokens`, which is a real wire-format difference.
import { FidelityError, type CanonicalResponseRequest, type JsonObject, type OutputItem } from '@tokedex/core/ir';

export function mergeExtension(
  wire: Record<string, unknown>,
  node: { readonly extensions?: Readonly<Record<string, JsonObject>> },
  path: string,
): Record<string, unknown> {
  const extension = node.extensions?.['openai.responses'];
  if (extension === undefined) return wire;
  for (const key of Object.keys(extension)) {
    if (key in wire) throw new FidelityError([{ path: `${path}.extensions.openai.responses.${key}`, feature: 'canonical field override', fidelity: 'unsupported' }]);
  }
  return { ...wire, ...extension };
}

export function computerScreenshot(source: Extract<OutputItem, { type: 'computer_call_output' }>['output']['source']): Record<string, unknown> {
  if (source.type === 'url') return { type: 'computer_screenshot', image_url: source.url };
  if (source.type === 'file_id') return { type: 'computer_screenshot', file_id: source.fileId };
  return { type: 'computer_screenshot', image_url: `data:${source.mediaType};base64,${source.data}` };
}

export function toolChoiceToWire(value: NonNullable<CanonicalResponseRequest['toolChoice']>): unknown {
  if (typeof value === 'string') return value;
  const target = (entry: Exclude<typeof value, string | { readonly type: 'allowed_tools' }>): Record<string, unknown> => ({
    type: entry.type,
    ...('name' in entry ? { name: entry.name } : {}),
    ...('serverLabel' in entry ? { server_label: entry.serverLabel } : {}),
  });
  if (value.type === 'allowed_tools') return { type: value.type, mode: value.mode, tools: value.tools.map((entry) => target(entry as never)) };
  return target(value);
}

export function textToWire(value: NonNullable<CanonicalResponseRequest['text']>, path: string): unknown {
  const format = value.format;
  const wireFormat = format == null
    ? format
    : format.type === 'json_schema'
      ? {
          type: format.type,
          name: format.name,
          ...(format.description !== undefined ? { description: format.description } : {}),
          schema: format.schema,
          ...(format.strict !== undefined ? { strict: format.strict } : {}),
        }
      : { ...format };
  return mergeExtension({
    ...(format !== undefined ? { format: wireFormat } : {}),
    ...(value.verbosity !== undefined ? { verbosity: value.verbosity } : {}),
  }, value, path);
}
