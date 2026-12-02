// The document port a self-host gateway gives its compiled Engine: a fetch
// for the document URLs callers send that connects only to public addresses,
// whatever a proxy setting says.

import type { LookupFunction } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { publicDocumentFetch } from '@tokedex/core/provider-utils';
import { createGuardedLookup, type GuardedLookupOptions } from './operator/egress.js';
import type { OperatorOrigin } from './operator/address-policy.js';

export interface CompiledDocumentServices {
  readonly documentFetch: typeof fetch;
  close(): Promise<void>;
}

export interface CompiledDocumentServicesOptions {
  /** Test seam: resolves a document URL's host. */
  readonly resolve?: GuardedLookupOptions['resolve'];
}

// Every document connection is judged as public https, whichever host it names.
const DOCUMENT_ORIGIN: OperatorOrigin = Object.freeze({
  baseUrl: 'https://document.invalid', origin: 'https://document.invalid', scheme: 'https:', hostname: 'document.invalid', port: 443,
});

/**
 * The pool document URLs are fetched over, connecting only where `lookup`
 * allows. It sets no response cap of its own: the document fetch caps the
 * body and reports a document over it as too large, where a pool cap would
 * cut the socket first and leave the document looking unreachable.
 */
export function createDocumentDispatcher(lookup: LookupFunction): Agent {
  return new Agent({ connect: { lookup, timeout: 10_000 }, headersTimeout: 30_000, bodyTimeout: 30_000 });
}

export function createCompiledDocumentServices(options: CompiledDocumentServicesOptions = {}): CompiledDocumentServices {
  // Opened on the first document URL, so a gateway that is never sent one holds no pool.
  let dispatcher: Agent | undefined;
  const opened = () => dispatcher ??= createDocumentDispatcher(createGuardedLookup({
    origin: DOCUMENT_ORIGIN, policy: { allowPrivateNetworkOrigins: false }, ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
  }));
  const documentFetch = publicDocumentFetch({
    transport: async (url, init) => await undiciFetch(url, { ...(init as Parameters<typeof undiciFetch>[1]), dispatcher: opened() }) as unknown as Response,
  });
  return {
    documentFetch,
    close: async () => { await dispatcher?.close(); },
  };
}
