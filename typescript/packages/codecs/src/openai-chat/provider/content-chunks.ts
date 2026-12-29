import { string, object } from '../../shared/wire.js';

type ContentChunk =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'thinking'; readonly texts: readonly string[]; readonly open: boolean };

// Assistant content chunks (Mistral's), in order. Anything but text, and
// thinking made of text, fails the turn rather than reading as an empty one.
export function contentChunks(content: readonly unknown[], path: string): ContentChunk[] {
  return content.map((raw, index): ContentChunk => {
    const at = `${path}[${index}]`;
    const chunk = object(raw, at);
    if (chunk['type'] === 'text') return { type: 'text', text: string(chunk['text'], `${at}.text`) };
    if (chunk['type'] !== 'thinking') throw new TypeError(`${at}.type: unsupported Mistral content chunk ${JSON.stringify(chunk['type'])}`);
    if (chunk['closed'] !== undefined && typeof chunk['closed'] !== 'boolean') throw new TypeError(`${at}.closed: expected a boolean`);
    // The canonical reasoning item has no carrier Mistral's signature could be replayed from.
    if (chunk['signature'] !== undefined && chunk['signature'] !== null && chunk['signature'] !== '') throw new TypeError(`${at}.signature: a signed Mistral thinking chunk cannot be replayed, so it is refused`);
    const thinking = chunk['thinking'];
    if (!Array.isArray(thinking)) throw new TypeError(`${at}.thinking: expected a chunk list`);
    return {
      type: 'thinking',
      open: chunk['closed'] === false,
      texts: thinking.map((rawInner, innerIndex) => {
        const innerAt = `${at}.thinking[${innerIndex}]`;
        const inner = object(rawInner, innerAt);
        if (inner['type'] === 'reference' || inner['type'] === 'tool_reference') throw new TypeError(`${innerAt}.type: a ${inner['type']} chunk comes from a Mistral built-in tool this adapter does not offer`);
        if (inner['type'] !== 'text') throw new TypeError(`${innerAt}.type: unsupported Mistral thinking chunk ${JSON.stringify(inner['type'])}`);
        return string(inner['text'], `${innerAt}.text`);
      }),
    };
  });
}

export type ChunkLane = { lane: 'text' | 'reasoning'; text: string; open: boolean };

// Each lane fragment of a content chunk list in order, dropping empty text.
// Buffered and streamed content both read through this, so consecutive
// fragments of one lane join and an empty thinking chunk splits nothing.
// A thinking chunk with no text stays as an empty fragment: it only says
// whether the reasoning before it is still open, as a closing chunk does.
export function chunkLanes(chunks: readonly ContentChunk[]): ChunkLane[] {
  return chunks.flatMap((chunk): ChunkLane[] => {
    if (chunk.type === 'text') return chunk.text === '' ? [] : [{ lane: 'text', text: chunk.text, open: false }];
    const texts = chunk.texts.filter((text) => text !== '');
    return texts.length === 0 ? [{ lane: 'reasoning', text: '', open: chunk.open }] : texts.map((text) => ({ lane: 'reasoning', text, open: chunk.open }));
  });
}
