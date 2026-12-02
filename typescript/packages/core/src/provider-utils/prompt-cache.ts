/** Derive opaque provider affinity from length-framed big-endian UTF-16 parts. */
export async function promptCacheAffinity(provider: string, model: string, scope: string, key: string): Promise<string> {
  const parts = ['prompt-cache-affinity.v1', provider, model, scope, key];
  const framed = new DataView(new ArrayBuffer(parts.reduce((length, part) => length + 4 + 2 * part.length, 0)));
  let offset = 0;
  for (const part of parts) {
    framed.setUint32(offset, part.length);
    offset += 4;
    for (let index = 0; index < part.length; index += 1, offset += 2) framed.setUint16(offset, part.charCodeAt(index));
  }
  const digest = await crypto.subtle.digest('SHA-256', framed.buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
