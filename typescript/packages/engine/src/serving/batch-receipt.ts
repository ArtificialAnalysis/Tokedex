import type { CompiledBatchLocator } from './native-batch.js';

export const BATCH_RECEIPT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const NONCE_BYTES = 12;
const encoder = new TextEncoder();

interface Receipt {
  readonly expiresAt: number;
  readonly locator: CompiledBatchLocator;
}

export async function batchReceiptKey(secret: string): Promise<CryptoKey> {
  if (secret.length === 0) throw new Error('Missing Native Batch receipt secret');
  const material = await crypto.subtle.digest('SHA-256', encoder.encode(`tokedex/http-batch/receipt-key/v1\0${secret}`));
  return crypto.subtle.importKey('raw', material, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export function batchReceiptContext(options: { readonly tenantId: string; readonly ownerKey: string }, domain = 'tokedex/http-batch/v1'): Uint8Array<ArrayBuffer> {
  return encoder.encode(JSON.stringify([domain, options.tenantId, options.ownerKey]));
}

export async function sealBatchReceipt(key: CryptoKey, context: Uint8Array<ArrayBuffer>, receipt: Receipt): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: context }, key, encoder.encode(JSON.stringify(receipt)),
  );
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(ciphertext))).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

export async function openBatchReceipt(key: CryptoKey, context: Uint8Array<ArrayBuffer>, id: string, now: number): Promise<CompiledBatchLocator | undefined> {
  try {
    const bytes = Uint8Array.from(atob(id.replace(/-/gu, '+').replace(/_/gu, '/')), (char) => char.charCodeAt(0));
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.subarray(0, NONCE_BYTES), additionalData: context }, key, bytes.subarray(NONCE_BYTES),
    );
    const receipt = JSON.parse(new TextDecoder().decode(plaintext)) as Receipt;
    return receipt.expiresAt > now ? receipt.locator : undefined;
  } catch {
    return undefined;
  }
}

export const BATCH_CLIENT_DIALECTS = {
  'chat.completions': 'openai.chat-completions',
  responses: 'openai.responses',
  messages: 'anthropic.messages',
  generateContent: 'google.generate-content',
} as const;
