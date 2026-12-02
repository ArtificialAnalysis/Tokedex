// Provider-owned file references: a file already in one provider's own file
// store, named by the ID that store issued or by a URL that store issued:
// Moonshot's `ms://` scheme, or any URL on Gemini's API origin, which is where
// the Files API's URIs point. Only that provider can read one, and only
// through the account that uploaded it, so admission binds each reference to
// one account before dispatch and every encoder refuses one another provider
// owns. Admission and the encoders read references through this one module so
// they agree on what a reference is and who owns it.

import type { BinarySource, CanonicalResponseRequest, FidelityIssue, InputContentPart, InputItem, OutputContentPart } from '@tokedex/core/ir';

import { PROVIDER_FILE_URL_ORIGINS, PROVIDER_FILE_URL_SCHEMES } from './provider-file-url-schemes.generated.js';

/** The URL's origin, lowercased as a URL parser writes it, or undefined for a URL that does not parse. */
function urlOrigin(url: string): string | undefined {
  try { return new URL(url).origin; } catch { return undefined; }
}

/** The provider whose file store a URL names, or undefined for an ordinary URL. */
export function providerFileUrlOwner(url: string): string | undefined {
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//u.exec(url)?.[1];
  if (scheme === undefined) return undefined;
  const owner = PROVIDER_FILE_URL_SCHEMES.get(scheme.toLowerCase());
  if (owner !== undefined) return owner;
  // Every URL on a reviewed origin is the owner's, whatever its path, so a
  // spelling the store did not issue still reaches only that provider.
  const origin = scheme.toLowerCase() === 'https' ? urlOrigin(url) : undefined;
  return origin === undefined ? undefined : PROVIDER_FILE_URL_ORIGINS.get(origin);
}

/** Whether a provider owns a reviewed file URL scheme. */
export function ownsProviderFileUrlScheme(provider: string): boolean {
  return Array.from(PROVIDER_FILE_URL_SCHEMES.values()).includes(provider);
}

/** How a source names a provider's file: by the ID it issued, or by its file URL. */
export type FileReferenceCarrier = 'file_id' | 'url';

/** Whether a source is a provider file reference, how it names the file, and who owns it when the source says. */
export function sourceFileReference(source: BinarySource): { readonly carrier: FileReferenceCarrier; readonly provider?: string } | undefined {
  if (source.type === 'file_id') return { carrier: 'file_id', ...(source.provider === undefined ? {} : { provider: source.provider }) };
  if (source.type !== 'url') return undefined;
  const provider = providerFileUrlOwner(source.url);
  return provider === undefined ? undefined : { carrier: 'url', provider };
}

/**
 * The input kind a reference is read as. Every encoder sends an image file as
 * the image it is, so it is an image here too.
 */
export type FileReferenceKind = 'image' | 'file' | 'audio' | 'video';

type Part = InputContentPart | OutputContentPart;

/** Where a reference rides: a content part of this type, a computer call's screenshot, or a Code Interpreter tool's container. */
export type FileReferencePart = Extract<Part, { readonly source: BinarySource }>['type'] | 'computer_screenshot' | 'code_interpreter_container';

export interface RequestedFileReference {
  /** The path of the source, as fidelity issues name it. */
  readonly path: string;
  readonly part: FileReferencePart;
  readonly kind: FileReferenceKind;
  readonly carrier: FileReferenceCarrier;
  /** The provider whose store holds the file, when the request fixes it. */
  readonly provider?: string;
  /** The file URL a `url` carrier names. */
  readonly url?: string;
}

function imageMime(mime: string | null | undefined): boolean {
  return mime?.trim().toLowerCase().startsWith('image/') === true;
}

function partKind(part: Part): FileReferenceKind | undefined {
  switch (part.type) {
    case 'input_image': return 'image';
    case 'input_file': return imageMime(part.source.mediaType) ? 'image' : 'file';
    case 'input_audio': return 'audio';
    case 'input_video': return 'video';
    case 'output_media': return part.modality === 'file' && imageMime(part.source.mediaType) ? 'image' : part.modality;
    default: return undefined;
  }
}

function located(source: BinarySource, part: FileReferencePart, kind: FileReferenceKind, path: string): RequestedFileReference[] {
  const reference = sourceFileReference(source);
  return reference === undefined ? [] : [{ path: `${path}.source`, part, kind, ...reference, ...(source.type === 'url' ? { url: source.url } : {}) }];
}

function partReferences(parts: unknown, path: string): RequestedFileReference[] {
  if (!Array.isArray(parts)) return [];
  return (parts as readonly Part[]).flatMap((part, index) => {
    const kind = partKind(part);
    return kind === undefined || !('source' in part) ? [] : located(part.source, part.type, kind, `${path}[${index}]`);
  });
}

const record = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : undefined;

// A Code Interpreter container lists the files to mount by the IDs the
// provider's store issued: canonically `fileIds`, and `file_ids` where a
// caller or extension writes the wire's own spelling, which reaches the wire
// unchanged.
function containerReferences(container: unknown, path: string): RequestedFileReference[] {
  const fields = record(container);
  if (fields === undefined) return [];
  return (['fileIds', 'file_ids'] as const).flatMap((key) => {
    const ids = fields[key];
    return Array.isArray(ids)
      ? ids.flatMap((id, index): RequestedFileReference[] => typeof id === 'string'
        ? [{ path: `${path}.${key}[${index}]`, part: 'code_interpreter_container', kind: 'file', carrier: 'file_id' }]
        : [])
      : [];
  });
}

// The Responses codec's own nesting bound for namespace and tool-search groups.
const MAX_NESTED_TOOLS = 8;

// Every Code Interpreter container among tool declarations, including those
// a namespace, tool search or deferred group nests: in its canonical config,
// or at the top level of a raw wire declaration.
function toolReferences(tools: unknown, path: string, depth = 0): RequestedFileReference[] {
  if (!Array.isArray(tools) || depth > MAX_NESTED_TOOLS) return [];
  return tools.flatMap((entry, index) => {
    const tool = record(entry);
    if (tool === undefined) return [];
    const at = `${path}[${index}]`;
    if (tool['type'] === 'code_interpreter') return containerReferences(tool['container'], `${at}.container`);
    const config = record(tool['config']);
    return [
      ...(config === undefined ? [] : toolReferences(config['tools'], `${at}.config.tools`, depth + 1)),
      ...toolReferences(tool['tools'], `${at}.tools`, depth + 1),
    ];
  });
}

function itemReferences(item: InputItem, path: string): RequestedFileReference[] {
  switch (item.type) {
    case 'message': return partReferences(item.content, `${path}.content`);
    case 'function_call_output':
    case 'custom_tool_call_output': return partReferences(item.output, `${path}.output`);
    case 'computer_call_output': return located(item.output.source, 'computer_screenshot', 'image', `${path}.output`);
    // Tools a developer adds mid-conversation, or a tool search returns, are declared as sent.
    case 'additional_tools':
    case 'tool_search_output': return toolReferences(item.tools, `${path}.tools`);
    default: return [];
  }
}

// A stored prompt's variables are raw Responses input parts, sent as given; a
// file or image variable naming a file ID is a reference like any other.
function promptVariableReferences(variables: unknown, path: string): RequestedFileReference[] {
  if (variables === null || typeof variables !== 'object' || Array.isArray(variables)) return [];
  return Object.entries(variables).flatMap(([name, value]): RequestedFileReference[] => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
    const { type, file_id: fileId } = value as Readonly<Record<string, unknown>>;
    if ((type !== 'input_file' && type !== 'input_image') || typeof fileId !== 'string') return [];
    return [{ path: `${path}[${JSON.stringify(name)}]`, part: type, kind: type === 'input_image' ? 'image' : 'file', carrier: 'file_id' }];
  });
}

const responsesExtension = (node: { readonly extensions?: Readonly<Record<string, unknown>> } | null | undefined): Readonly<Record<string, unknown>> | undefined =>
  record(node?.extensions?.['openai.responses']);

/** Every place a request's stored-prompt variables reach the wire: the canonical prompt, its extension, or the request's extension. */
function promptReferences(request: CanonicalResponseRequest): RequestedFileReference[] {
  const extensionPrompt = responsesExtension(request)?.['prompt'];
  return [
    ...promptVariableReferences(request.prompt?.variables, '$.prompt.variables'),
    ...promptVariableReferences(responsesExtension(request.prompt)?.['variables'], '$.prompt.extensions.openai.responses.variables'),
    ...(extensionPrompt !== null && typeof extensionPrompt === 'object'
      ? promptVariableReferences((extensionPrompt as Readonly<Record<string, unknown>>)['variables'], '$.extensions.openai.responses.prompt.variables')
      : []),
  ];
}

/**
 * Every provider file reference a request sends: in its instructions and
 * input (message parts, tool outputs, computer screenshots, replayed output
 * media and tools declared mid-conversation), in its stored prompt's
 * variables, and in the Code Interpreter containers of its tools, whether
 * canonical or raw tools in its Responses extension.
 */
export function requestedFileReferences(request: CanonicalResponseRequest): readonly RequestedFileReference[] {
  const scan = (items: unknown, root: string) => Array.isArray(items)
    ? (items as readonly InputItem[]).flatMap((item, index) => itemReferences(item, `${root}[${index}]`))
    : [];
  return [
    ...scan(request.instructions, '$.instructions'), ...scan(request.input, '$.input'), ...promptReferences(request),
    ...toolReferences(request.tools, '$.tools'), ...toolReferences(responsesExtension(request)?.['tools'], '$.extensions.openai.responses.tools'),
  ];
}

export const FOREIGN_FILE_REFERENCE_CODE = 'provider.file_reference.foreign_owner';

/**
 * A refusal for each reference owned by a provider other than `owner`, the
 * provider whose file store this target reads (none for a target that reads
 * no provider's files). `target` names the wire in the reason.
 */
export function foreignFileReferenceIssues(request: CanonicalResponseRequest, owner: string | undefined, target: string): FidelityIssue[] {
  return requestedFileReferences(request).flatMap((reference) => reference.provider === undefined || reference.provider === owner ? [] : [{
    code: FOREIGN_FILE_REFERENCE_CODE,
    path: reference.path,
    feature: 'provider file reference',
    fidelity: 'unsupported' as const,
    reason: `${target} cannot read a file held by ${reference.provider}: only ${reference.provider} can, through the account that uploaded it`,
  }]);
}

/**
 * Whether a provider's own wire can send a reference: the reference names
 * that provider or no owner, and the provider's encoder for the dialect has a
 * carrier for it. These are the carriers the encoders emit: the Responses API
 * takes a file ID for an image, a document or a computer screenshot; OpenAI's
 * Chat Completions takes one for a document only; Anthropic Messages takes a
 * Files API ID for an image or a document; a Chat host whose file URL this
 * module recognizes takes that URL where an image URL goes; Gemini takes its
 * own Files API URI as any media part's `fileData`; and only the Responses
 * API has a Code Interpreter container to mount files in. Nothing else
 * carries a reference, so admission routes a request carrying one only to
 * members this admits.
 */
export function carriesFileReference(target: { readonly providerId: string; readonly providerDialectId: string }, reference: RequestedFileReference): boolean {
  if (reference.provider !== undefined && reference.provider !== target.providerId) return false;
  if (reference.part === 'code_interpreter_container') return target.providerDialectId === 'openai.responses';
  const imageOrDocument = (reference.part === 'input_image' || reference.part === 'input_file') && (reference.kind === 'image' || reference.kind === 'file');
  if (reference.carrier === 'url' && target.providerDialectId === 'google.generate-content') return reference.part !== 'computer_screenshot';
  if (reference.carrier === 'url') return target.providerDialectId === 'openai.chat-completions' && imageOrDocument && reference.kind === 'image';
  switch (target.providerDialectId) {
    case 'openai.responses': return imageOrDocument || reference.part === 'computer_screenshot';
    case 'openai.chat-completions': return target.providerId === 'openai' && imageOrDocument && reference.kind === 'file';
    case 'anthropic.messages': return target.providerId === 'anthropic' && imageOrDocument;
    default: return false;
  }
}
