// Gateway-dialect conformance vectors — the CROSS-LANGUAGE pin for tool-call
// signatures on the three server dialects. The committed JSON at
// `conformance/vectors/gateway-dialects/tool-call-signature.json` is generated
// FROM these same codecs by `_test-suite/src/export-conformance.ts`; this suite
// asserts the shipped codecs back against it, so the generator and the runtime
// can never drift. The Python and Rust ports consume the identical file.
//
// Pinned per client dialect: (1) a signed tool call survives wire→IR→wire, (2) an
// unsigned one emits a byte-identical no-key wire (FULL match on the wire
// tool-call object), (3) an empty-string signature is absent in both directions.

import { beforeAll, describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import type { ChatResponse, EncodeMeta, Message } from '@tokedex/core';
import { encodeResponse as encodeOpenAiChat } from './openai-chat/encode.js';
import { decodeRequest as decodeOpenAiChat } from './openai-chat/decode-request.js';
import { encodeResponse as encodeResponses } from './responses/encode.js';
import { decodeRequest as decodeResponses } from './responses/decode-request.js';
import { encodeResponse as encodeAnthropic } from './anthropic/encode.js';
import { decodeRequest as decodeAnthropic } from './anthropic/decode-request.js';

// src → codecs → packages → typescript → <repo root>
const VECTOR_URL = new URL(
  '../../../../conformance/vectors/gateway-dialects/tool-call-signature.json',
  import.meta.url
);

interface DialectCase {
  readonly name: string;
  readonly description: string;
  readonly egress: { readonly response: ChatResponse; readonly expectedToolCallWire: unknown };
  readonly ingress: { readonly wireRequest: unknown; readonly expectedToolCalls: ReadonlyArray<unknown> };
}

interface DialectVectors {
  readonly meta: EncodeMeta;
  readonly signature: string;
  readonly dialects: ReadonlyArray<{
    readonly dialect: string;
    readonly signatureWirePath: string;
    readonly cases: ReadonlyArray<DialectCase>;
  }>;
}

// Per-dialect plumbing, mirroring the exporter's drivers: emit the ONE wire
// tool-call object from an IR response, and decode a client request's tool
// calls back to the pinned IR projection.
type Emit = (response: ChatResponse, meta: EncodeMeta) => unknown;
type Decode = (wireRequest: unknown) => ReadonlyArray<unknown>;

function project(messages: ReadonlyArray<Message>): ReadonlyArray<unknown> {
  const out: unknown[] = [];
  for (const message of messages) {
    if (message.role !== 'assistant' || message.toolCalls === undefined) continue;
    for (const call of message.toolCalls) {
      out.push({
        id: call.id,
        name: call.name,
        arguments: call.arguments,
        ...(call.signature !== undefined ? { signature: call.signature } : {}),
      });
    }
  }
  return out;
}

const DRIVERS: Readonly<Record<string, { emit: Emit; decode: Decode }>> = {
  'openai-chat': {
    emit: (response, meta) => encodeOpenAiChat(response, meta).choices[0]?.message.tool_calls?.[0],
    decode: (wireRequest) => project(decodeOpenAiChat(wireRequest).request.messages),
  },
  responses: {
    emit: (response, meta) => encodeResponses(response, meta).output.find((i) => i.type === 'function_call'),
    decode: (wireRequest) => project(decodeResponses(wireRequest).request.messages),
  },
  anthropic: {
    emit: (response, meta) => encodeAnthropic(response, meta).content[0],
    decode: (wireRequest) => project(decodeAnthropic(wireRequest).request.messages),
  },
};

let vectors: DialectVectors;

beforeAll(async () => {
  vectors = JSON.parse(await readFile(fileURLToPath(VECTOR_URL), 'utf8')) as DialectVectors;
});

describe('gateway-dialect conformance: tool-call signature', () => {


  it('the signed case is a wire→IR→wire fixed point in every dialect', () => {
    for (const entry of vectors.dialects) {
      const driver = DRIVERS[entry.dialect]!;
      const c = entry.cases.find((x) => x.name === 'signed_survives_wire_to_ir_to_wire');
      assert.ok(c !== undefined, `${entry.dialect}: missing the signed round-trip case`);
      const decoded = driver.decode(c.ingress.wireRequest) as ReadonlyArray<{ signature?: string }>;
      assert.equal(
        decoded[0]?.signature,
        vectors.signature,
        `${entry.dialect}: ingress lost the signature (wire home: ${entry.signatureWirePath})`
      );
      // Re-encoding the decoded IR reproduces the SAME wire object.
      const reencoded = driver.emit(
        { ...c.egress.response, toolCalls: decoded as ChatResponse['toolCalls'] },
        vectors.meta
      );
      assert.deepEqual(reencoded, c.egress.expectedToolCallWire, `${entry.dialect}: re-encode is not a fixed point`);
    }
  });

  it('the unsigned and empty-signature cases emit the identical key-less wire', () => {
    for (const entry of vectors.dialects) {
      const unsigned = entry.cases.find((c) => c.name === 'unsigned_emits_no_signature_key');
      const empty = entry.cases.find((c) => c.name === 'empty_signature_is_absent_in_both_directions');
      assert.ok(unsigned !== undefined && empty !== undefined, `${entry.dialect}: missing a no-signature case`);
      assert.deepEqual(
        empty.egress.expectedToolCallWire,
        unsigned.egress.expectedToolCallWire,
        `${entry.dialect}: an empty signature must produce the same wire as no signature at all`
      );
      const wire = JSON.stringify(unsigned.egress.expectedToolCallWire);
      assert.ok(!wire.includes('signature'), `${entry.dialect}: unsigned wire mentions a signature key: ${wire}`);
    }
  });
});
