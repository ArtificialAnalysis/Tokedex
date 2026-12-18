import { toolArgumentsKey, type CanonicalResponseRequest, type InputItem, type JsonObject, type ModelInvocationResult, type ModelStreamEvent, type OutputItem } from '@tokedex/core/ir';

// Both public APIs echo the search id. Keep the provider's encrypted results
// inside an authenticated, owner-scoped id, including when storage is off.
// Never put the native blocks in a public action or a source annotation.
const PREFIX = 'srvtoolu_tokedex_v1_';
const encoder = new TextEncoder();
let localKey: Promise<CryptoKey> | undefined;
type SearchKey = () => Promise<CryptoKey>;

export function searchKey(tenant: string, owner: string, secret?: () => string): SearchKey {
  let key: Promise<CryptoKey> | undefined;
  return () => key ??= (async () => {
    // An embedded router without a host secret has process-local custody.
    const material = secret === undefined
      ? await (localKey ??= crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']))
      : await crypto.subtle.importKey('raw', encoder.encode(secret()), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const scope = encoder.encode(JSON.stringify(['tokedex/search-replay/v1', tenant, owner]));
    return crypto.subtle.importKey('raw', await crypto.subtle.sign('HMAC', material, scope), 'AES-GCM', false, ['encrypt', 'decrypt']);
  })();
}

type Search = Extract<InputItem, { type: 'web_search_call' }>;
interface Replay {
  readonly deployment: string;
  readonly pair: JsonObject;
}
const restored = new WeakMap<CanonicalResponseRequest, ReadonlyMap<string, Replay>>();

function binding(item: Search, tools: CanonicalResponseRequest['tools']) {
  return encoder.encode(toolArgumentsKey(JSON.stringify([tools, item.status, item.action])));
}

export function signedSearch(request: CanonicalResponseRequest): boolean {
  if (!Array.isArray(request.input)) return false;
  const signed = new Set<string>();
  for (const item of request.input as readonly InputItem[]) {
    if (item.type === 'reasoning' && (item.providerState?.[0]?.type === 'anthropic.thinking'
      || item.providerState?.[0]?.type === 'minimax.thinking' || item.providerState?.[0]?.type === 'anthropic.redacted_thinking')) signed.add(item.assistantMessageId);
  }
  return signed.size > 0 && request.input.some((item) => item.type === 'web_search_call' && signed.has(item.assistantMessageId));
}

function hasProtectedSearch(request: CanonicalResponseRequest): boolean {
  return Array.isArray(request.input) && request.input.some((item) => item.type === 'web_search_call' && item.id?.startsWith(PREFIX));
}

export function hasRawSignedSearch(request: CanonicalResponseRequest): boolean {
  return Array.isArray(request.input) && request.input.some((item) => item.type === 'web_search_call'
    && !item.id?.startsWith(PREFIX) && item.extensions?.['anthropic.messages'] !== undefined) && signedSearch(request);
}

export async function openSearches(request: CanonicalResponseRequest, key: SearchKey): Promise<void> {
  if (!Array.isArray(request.input) || !hasProtectedSearch(request) || !signedSearch(request)) return;
  restored.delete(request);
  const pairs = new Map<string, Replay>();
  for (const item of request.input as readonly InputItem[]) {
    if (item.type !== 'web_search_call' || !item.id?.startsWith(PREFIX)) continue;
    if (pairs.has(item.id)) return;
    try {
      const bytes = Uint8Array.from(atob(item.id.slice(PREFIX.length).replace(/-/gu, '+').replace(/_/gu, '/')), (char) => char.charCodeAt(0));
      const plaintext = await crypto.subtle.decrypt({
        name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: binding(item, request.tools),
      }, await key(), bytes.subarray(12));
      pairs.set(item.id, JSON.parse(new TextDecoder().decode(plaintext)) as Replay);
    } catch {
      // Admission refuses an unopened id before selecting any provider.
      return;
    }
  }
  if (pairs.size > 0) restored.set(request, pairs);
}

export function carrySearches(from: CanonicalResponseRequest, to: CanonicalResponseRequest): void {
  const pairs = restored.get(from);
  if (pairs !== undefined) restored.set(to, pairs);
}

export function restoreSearch(item: Search, request: CanonicalResponseRequest): Search | undefined {
  if (!item.id) return undefined;
  const replay = restored.get(request)?.get(item.id);
  if (!replay) {
    // Native Messages clients can also supply the provider's original blocks.
    const result = item.extensions?.['anthropic.messages']?.['result'] as JsonObject | undefined;
    const content = result?.['content'];
    return !item.id.startsWith(PREFIX) && content !== undefined && (!Array.isArray(content)
      || content.every((entry) => typeof entry?.encrypted_content === 'string' && entry.encrypted_content !== '')) ? item : undefined;
  }
  const id = (replay.pair['call'] as JsonObject)['id'] as string;
  return { ...item, id, extensions: { 'anthropic.messages': { ...replay.pair, deployment: replay.deployment } } };
}

// A stream names the same action at item start, item completion and in the
// terminal response. Seal it once per attempt so every frame agrees.
export class SearchReplay {
  readonly #ids = new Map<string, string>();
  constructor(private readonly key: SearchKey, private readonly deployment: string, private readonly tools: CanonicalResponseRequest['tools']) {}

  async #item(item: OutputItem): Promise<OutputItem> {
    if (item.type !== 'web_search_call') return item;
    const pair = item.extensions?.['anthropic.messages'];
    if (!pair) return item;
    let id = this.#ids.get(item.id);
    if (!id) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const status = Array.isArray((pair['result'] as JsonObject)['content']) ? 'completed' : 'failed';
      const ciphertext = await crypto.subtle.encrypt({
        name: 'AES-GCM', iv, additionalData: binding({ ...item, status }, this.tools),
      }, await this.key(), encoder.encode(JSON.stringify({ deployment: this.deployment, pair })));
      const bytes = new Uint8Array(12 + ciphertext.byteLength);
      bytes.set(iv);
      bytes.set(new Uint8Array(ciphertext), 12);
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
      id = PREFIX + btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
      this.#ids.set(item.id, id);
    }
    const { extensions: _private, ...visible } = item;
    return { ...visible, id };
  }

  async result(result: ModelInvocationResult): Promise<ModelInvocationResult> {
    return { ...result, responses: await Promise.all(result.responses.map(async (response) => ({
      ...response, output: await Promise.all(response.output.map((item) => this.#item(item))),
    }))) };
  }

  async *stream(events: AsyncIterable<ModelStreamEvent>): AsyncGenerator<ModelStreamEvent> {
    for await (const packet of events) {
      const event = packet.event;
      switch (event.type) {
        case 'response.output_item.added': case 'response.output_item.done':
          yield { ...packet, event: { ...event, item: await this.#item(event.item) } } as ModelStreamEvent;
          break;
        case 'response.completed': case 'response.incomplete': case 'response.failed':
          yield { ...packet, event: { ...event, response: { ...event.response, output: await Promise.all(event.response.output.map((item) => this.#item(item))) } } } as ModelStreamEvent;
          break;
        default: yield packet;
      }
    }
  }
}
