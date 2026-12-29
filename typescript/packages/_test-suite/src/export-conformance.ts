// Generates the shared, language-neutral JSON under `conformance/vectors/`
// from the TypeScript sources of truth (the provider contract fixtures, the
// codecs, the gateway's config, auth and observability code), so the Rust and
// Python ports stay byte-faithful. `export-conformance.test.ts` beside it holds
// every committed file to this output as a file snapshot, and fails on a
// committed vector this no longer writes; `pnpm export:conformance` (from
// typescript/) rewrites them.
//
// What it emits:
//   conformance/vectors/<provider>/{base,vision,streaming,tool-streaming,
//       structured,multiple-system,parallel-tools,reasoning,cache-control}.json
//   conformance/vectors/<provider>/index.json          (suite manifest)
//   conformance/vectors/json-schema/strict-patch.json  (schema goldens)
//   conformance/vectors/ts-compiled/config-store/store-v2.json     (config-store golden)
//   conformance/vectors/ts-compiled/master-key-rotate/rotation.json (rotate transform golden)
//   conformance/vectors/ts-compiled/gateway-status/status.json     (status DTO golden)
//   conformance/vectors/access-token/token-v2.json     (access-token v2 grammar)
//   conformance/vectors/observability/console-otlp.json (console OTLP env)
//   conformance/vectors/observability/otlp-behavior.json (OTLP span behavior)
//   conformance/vectors/observability/default-enablement.json (global switch)
//   conformance/vectors/observability/request-opt-out.json (per-request opt-out)
//   conformance/vectors/run/*.json                  (buffered run behavior)
//   conformance/vectors/provider-routing/*.json     (provider order, follow-up retries)
//   conformance/vectors/workload-identity/minting.json (workload identity minting)
//   conformance/vectors/index.json                     (top-level manifest)
//
// The JSON shape is documented in `conformance/VECTORS.md`.

import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as z from 'zod';
import type { ZodTypeAny } from 'zod';

import type { ContractFixtures } from './fixtures.js';
import { CREDENTIAL_REDACTION_VECTORS } from './credential-redaction.js';
import { exportRunVectors } from './export-run-conformance.js';
import { exportObservabilityAttributionReadDtos } from './export-attribution-read-dtos.js';
// Provider contract fixtures (source of truth). Imported by relative path
// because they are package-internal (`src/contract.fixtures.ts`), not part
// of any package's public export surface.
import { openAiContractFixtures } from '../../providers/openai/src/contract.fixtures.js';
import { anthropicContractFixtures } from '../../providers/anthropic/src/contract.fixtures.js';
import { googleContractFixtures } from '../../providers/google/src/contract.fixtures.js';
import { localLlmContractFixtures } from '../../providers/openai-compatible/src/contract.fixtures.js';
import { openAiCompatibleHost } from '../../providers/openai-compatible/src/hosts.js';
import { bedrockConverseContractFixtures } from '../../providers/bedrock/src/contract.fixtures.js';
import { TENANT_SLOT_CASES } from '../../provider-configuration/src/tenant-slots.fixtures.js';
import { PROVIDER_ID_LIST_CASES, PROVIDER_ID_LIST_HEADERS, PROVIDER_ORDER_CASES } from '../../engine/src/groups/provider-order.fixtures.js';
import { FOLLOW_UP_RETRY_CASES, FOLLOW_UP_TURN_CASES } from '../../engine/src/routing/follow-up-retry.fixtures.js';
import { RETRY_AFTER_DATE_CASES, RETRY_AFTER_DELAY_CASES, RETRY_AFTER_MS_CASES, RETRY_AFTER_NOW, RETRY_AFTER_REFUSED_CASES } from '../../core/src/provider-utils/retry-after.fixtures.js';
import { workloadIdentityBindings } from '../../provider-configuration/src/auth-profiles.js';
import { WORKLOAD_IDENTITY_PRINCIPAL_CASES, WORKLOAD_IDENTITY_SCRIPTS, WORKLOAD_IDENTITY_VECTOR_NOTE } from '../../core/src/provider-utils/workload-identity.fixtures.js';
import { VERTEX_HOSTS, VERTEX_SERVICE_ACCOUNT_PROFILE, VERTEX_SERVICE_ACCOUNT_PROFILE_ID } from '../../provider-configuration/src/vertex-hosts.js';
// The strict-patcher itself (post-z.toJSONSchema + post-strict-patch).
import { strictPatchJsonSchema, zodToRawJsonSchema, zodToStrictJsonSchema } from '../../core/src/internal/json-schema.js';
// The gateway SERVER dialects (wire ⇄ IR for OUR clients). The gateway-dialect
// vectors below are emitted through these real codecs, never hand-computed.
import type { ChatResponse, Message } from '../../core/src/types.js';
import { encodeResponse as encodeOpenAiChatResponse } from '../../codecs/src/openai-chat/encode.js';
import { decodeRequest as decodeOpenAiChatRequest } from '../../codecs/src/openai-chat/decode-request.js';
import { encodeResponse as encodeResponsesResponse } from '../../codecs/src/responses/encode.js';
import { decodeRequest as decodeResponsesRequest } from '../../codecs/src/responses/decode-request.js';
import { encodeResponse as encodeAnthropicResponse } from '../../codecs/src/anthropic/encode.js';
import { decodeRequest as decodeAnthropicRequest } from '../../codecs/src/anthropic/decode-request.js';
import { encodeGeminiRequest } from '../../codecs/src/google/provider/encode-request.js';
import { GEMINI_PROFILE } from '../../codecs/src/google/provider/profile.js';
import {
  assertCanonicalResponseRequest,
  FidelityError,
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponseRequest,
  type InputItem,
} from '@tokedex/core/ir';
// The config-store narrower + business-rule gate (source of truth for the
// canonical `{ config, keys }` on-disk shape the store golden pins).
import { narrowConfigShape } from '../../gateway/src/config/parse.js';
import { validateConfig } from '../../gateway/src/config/validate-config.js';
// The real rotate transform + the real verifier derivation, so the
// master-key rotation golden below is EMITTED rather than hand-computed.
import { rotateMasterKeyVerifier } from '../../gateway/src/control-plane/operations.js';
import { computeMasterKeyVerifier } from '../../gateway/src/auth/master-key.js';
// The access-token v2 grammar (the pure module the gateway re-exports), the real
// verifier, and the suite's pinned root, so the token golden below is emitted.
import {
  ACCESS_TOKEN_SCANNER_PATTERN,
  ACCESS_TOKEN_TEST_ALLOWLIST_PATTERN,
  ACCESS_TOKEN_TYPES,
  BASE62_ALPHABET,
  BEARER_TOKEN_TYPES,
  accessTokenChecksum,
  accessTokenPreview,
  classifyAccessToken,
  crc32,
  formatAccessToken,
  isWellFormedAccessToken,
  parseAccessToken,
  type AccessTokenType,
} from '../../gateway-dashboard/src/access-token-grammar.js';
import { computeVerifier } from '../../gateway/src/auth/credential-verifier.js';
import { TEST_VERIFIER_ROOT } from '../../gateway/src/test-env.fixtures.js';
// The real status summarizer, so the gateway-status golden below is
// EMITTED rather than hand-computed.
import { status as summarizeGatewayStatus } from '../../gateway/src/control-plane/operations.js';
import type { StoreState } from '../../gateway/src/config/store-state.js';
// Global observability switch: the canonical resolver + its one startup
// diagnostic, and the per-request trace resolution + the real recorder gates. The
// two observability goldens below are computed THROUGH these, never by hand.
import {
  OBSERVABILITY_ENV_VAR,
  OBSERVABILITY_ENV_VAR_ALIAS,
  observabilityEnvWarning,
  resolveObservabilityEnabled,
} from '../../gateway/src/observability/store/index.js';
import { resolveRequestTrace } from '../../gateway/src/observability/request-context.js';
import { createObservabilityRecorder } from '../../gateway/src/observability/observability-recorder.js';
// DASH0 observability read-DTO contract: the type-only wire shapes (so the
// golden below is type-checked against the shipped contract) and the canonical
// bounded-error sanitizer (single source of truth for the sanitizer golden).
import type {
  SpanDetail,
  SpanError,
  StoreStatus,
  TokenTotals,
  TraceDetail,
  TraceListResponse,
  UsageRollupResponse,
} from '../../ports/src/observability-dto.js';
import { ERROR_FIELD_MAX_LENGTH, sanitizeErrorField } from '../../gateway-dashboard/src/observability-serialize.js';
// Control-event contract: type-only envelope (so the golden is type-checked
// against the shipped contract) + the canonical enum arrays (single source of
// truth for both the generated JSON Schema and the vectors — no drift).
import type { ControlChangeCompletedData, ControlEvent, ControlStatus } from '../../gateway-dashboard/src/control-events-dto.js';
import {
  CONTROL_ACTOR_KINDS,
  CONTROL_APPROVAL_OPERATIONS,
  CONTROL_APPROVAL_OUTCOMES,
  CONTROL_AUDIT_ACTIONS,
  CONTROL_AUTH_METHODS,
  CONTROL_AUTH_SUCCEEDED_METHODS,
  CONTROL_CHANGED_FIELDS,
  CONTROL_CORE_VOCABULARY,
  CONTROL_CREDENTIAL_ID_PATTERN,
  CONTROL_EVENT_CATEGORIES,
  CONTROL_EVENT_SEVERITIES,
  CONTROL_EVENT_SOURCES,
  CONTROL_EVENT_TYPES,
  CONTROL_FINGERPRINT_ID_PATTERN,
  CONTROL_KEY_ID_PATTERN,
  CONTROL_REASON_CODE_PATTERN,
  CONTROL_RECONCILE_RESOLUTIONS,
  CONTROL_RESOURCE_TYPES,
  CONTROL_ROUTE_TEMPLATE_PATTERN,
  CONTROL_SESSION_ID_PATTERN,
  CONTROL_SESSION_REVOKED_REASONS,
  CONTROL_PROVIDER_ID_PATTERN,
  CONTROL_STAGED_CHANGE_ID_PATTERN,
  CONTROL_STAGED_EDIT_KINDS,
  CONTROL_TERMINAL_OUTCOMES,
  CONTROL_USER_ID_PATTERN,
  CONTROL_WORKSPACE_ID_PATTERN,
  FORBIDDEN_DATA_KEYS,
  USER_MANAGEMENT_VOCABULARY,
} from '../../gateway-dashboard/src/control-events-validate.js';

// ── Paths ───────────────────────────────────────────────────────────────
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
// src → _test-suite → packages → typescript → <repo root>
const REPO_ROOT = join(SCRIPT_DIR, '..', '..', '..', '..');
export const VECTORS_DIR = join(REPO_ROOT, 'conformance', 'vectors');
// Language-neutral JSON Schemas live OUTSIDE the vectors tree, which the
// snapshot test holds to exactly what this writes.
const SCHEMAS_DIR = join(REPO_ROOT, 'conformance', 'schemas');

// Default base64 wire-marker the vision contract applies when a fixture
// does not supply its own (`run-vision-contract.ts`).
const DEFAULT_BASE64_WIRE_MARKER = /base64|data:[^"]+;base64,/;

// ── JSON conversion ──────────────────────────────────────────────────────
// Convert arbitrary fixture data into plain JSON-serializable values.
//   • Uint8Array  → array of byte values (the canonical `bytes` source IR;
//                    Rust decodes this into `Vec<u8>`).
//   • RegExp      → its `.source` string (Rust recompiles it).
//   • undefined   → dropped from objects (matches `JSON.stringify`).
//   • functions   → dropped (e.g. `makeProvider`, never data).
function toJson(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Uint8Array) return Array.from(value);
  if (value instanceof RegExp) return value.source;
  if (Array.isArray(value)) return value.map((v) => toJson(v));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined || typeof v === 'function') continue;
      out[k] = toJson(v);
    }
    return out;
  }
  if (typeof value === 'function') return undefined;
  return value;
}

// Every file this export writes, by absolute path, in the order written.
const written = new Map<string, string>();

function writeJson(absPath: string, data: unknown): void {
  written.set(absPath, `${JSON.stringify(data, null, 2)}\n`);
}

// Retry-After header (seconds) → milliseconds, mirroring the base contract
// runner (`Math.round(Number(header) * 1000)`).
function retryAfterMs(headers: Readonly<Record<string, string>> | undefined): number | undefined {
  if (!headers) return undefined;
  const raw = headers['Retry-After'] ?? headers['retry-after'];
  if (raw === undefined) return undefined;
  return Math.round(Number(raw) * 1000);
}

// ── Provider vector export ────────────────────────────────────────────────
function exportProvider(f: ContractFixtures): string[] {
  const provider = f.name;
  const dir = join(VECTORS_DIR, provider);
  const suites: string[] = [];

  // base — every provider. Carries the wire-shape knobs + negative cases
  // with their expected classification (from `run-base-contract.ts`).
  {
    const b = f.base;
    writeJson(join(dir, 'base.json'), {
      provider,
      suite: 'base',
      wire: {
        modelInWireBody: b.modelInWireBody ?? true,
        wireMessagesKey: b.wireMessagesKey ?? 'messages',
      },
      request: toJson(b.basicRequest),
      nativeRequestSubset: toJson(b.basicNativeRequest),
      nativeResponse: toJson(b.basicNativeResponse),
      expectedResponseSubset: toJson(b.basicExpectedResponse),
      negative: [
        {
          case: 'auth401',
          response: toJson(b.auth401Response),
          expected: { kind: 'Provider', subkind: 'Authentication', statusCode: 401 },
        },
        {
          case: 'rateLimit429',
          response: toJson(b.rateLimit429Response),
          expected: {
            kind: 'Provider',
            subkind: 'RateLimit',
            statusCode: 429,
            ...(retryAfterMs(b.rateLimit429Response.headers) !== undefined
              ? { retryAfterMs: retryAfterMs(b.rateLimit429Response.headers) }
              : {}),
          },
        },
        {
          case: 'contextOverflow',
          response: toJson(b.contextOverflowResponse),
          expected: { kind: 'Provider', subkind: 'ContextWindowExceeded' },
        },
        ...(b.untypedBadRequestResponse === undefined
          ? []
          : [
              {
                case: 'untypedBadRequest',
                response: toJson(b.untypedBadRequestResponse),
                expected: { kind: 'Provider', subkind: 'BadRequest', statusCode: 400 },
              },
            ]),
      ],
    });
    suites.push('base');
  }

  if (f.vision) {
    const v = f.vision;
    writeJson(join(dir, 'vision.json'), {
      provider,
      suite: 'vision',
      request: toJson(v.imageBytesRequest),
      nativeResponse: toJson(v.imageBytesNativeResponse),
      // Regex SOURCE string the wire body must match (proves image bytes
      // were base64-encoded). Defaults to the OpenAI/Anthropic marker.
      base64WireMarker: (v.base64WireMarker ?? DEFAULT_BASE64_WIRE_MARKER).source,
    });
    suites.push('vision');
  }

  if (f.streaming) {
    const s = f.streaming;
    writeJson(join(dir, 'streaming.json'), {
      provider,
      suite: 'streaming',
      request: toJson(s.basicRequest),
      // Present when the wire frames each SSE-notation record another way.
      ...(f.streamFraming !== undefined ? { streamFraming: f.streamFraming.name } : {}),
      basicStreamingSseBody: s.basicStreamingSseBody,
      midStreamErrorSseBody: s.midStreamErrorSseBody,
      // Present when the fixture pins the classified mid-stream error —
      // the cross-language byte-exact message pin.
      ...(s.midStreamErrorExpected !== undefined ? { midStreamErrorExpected: s.midStreamErrorExpected } : {}),
    });
    suites.push('streaming');
  }

  if (f.toolStreaming) {
    const t = f.toolStreaming;
    writeJson(join(dir, 'tool-streaming.json'), {
      provider,
      suite: 'tool-streaming',
      request: toJson(t.basicRequest),
      ...(f.streamFraming !== undefined ? { streamFraming: f.streamFraming.name } : {}),
      toolCallStreamingSseBody: t.toolCallStreamingSseBody,
      // Present only where the fixture pins the accumulated result (Google, to
      // lock the streaming signature path). `expectedToolCalls` carries the
      // optional `signature`; the port drives the SSE through its stream
      // accumulator and asserts `snapshot().toolCalls`.
      ...(t.expectedToolCalls !== undefined ? { expectedToolCalls: toJson(t.expectedToolCalls) } : {}),
    });
    suites.push('tool-streaming');
  }

  if (f.structuredOutput) {
    const o = f.structuredOutput;
    writeJson(join(dir, 'structured.json'), {
      provider,
      suite: 'structured',
      request: toJson(o.structuredRequest),
      nativeRequestSubset: toJson(o.structuredNativeRequest),
      nativeResponse: toJson(o.structuredNativeResponse),
      expectedParsed: toJson(o.expectedParsed),
    });
    suites.push('structured');
  }

  if (f.multipleSystemMessages) {
    const m = f.multipleSystemMessages;
    writeJson(join(dir, 'multiple-system.json'), {
      provider,
      suite: 'multiple-system',
      request: toJson(m.multiSystemRequest),
      nativeRequestSubset: toJson(m.multiSystemNativeRequest),
      nativeResponse: toJson(m.multiSystemNativeResponse),
    });
    suites.push('multiple-system');
  }

  if (f.parallelToolCalls) {
    const p = f.parallelToolCalls;
    writeJson(join(dir, 'parallel-tools.json'), {
      provider,
      suite: 'parallel-tools',
      request: toJson(p.toolCallRequest),
      nativeResponse: toJson(p.parallelToolCallsNativeResponse),
      expectedToolCalls: toJson(p.expectedToolCalls),
    });
    suites.push('parallel-tools');
  }

  if (f.reasoning) {
    const r = f.reasoning;
    writeJson(join(dir, 'reasoning.json'), {
      provider,
      suite: 'reasoning',
      request: toJson(r.reasoningRequest),
      nativeRequestSubset: toJson(r.reasoningNativeRequest),
      nativeResponse: toJson(r.reasoningNativeResponse),
      expectedReasoning: toJson(r.expectedReasoning),
    });
    suites.push('reasoning');
  }

  if (f.cacheControlHints) {
    const c = f.cacheControlHints;
    writeJson(join(dir, 'cache-control.json'), {
      provider,
      suite: 'cache-control',
      request: toJson(c.cacheableRequest),
      nativeResponse: toJson(c.cacheableNativeResponse),
      expectedWireMarkers: toJson(c.expectedWireMarkers),
    });
    suites.push('cache-control');
  }

  if (f.toolResultImages) {
    const t = f.toolResultImages;
    writeJson(join(dir, 'tool-result-images.json'), {
      provider,
      suite: 'tool-result-images',
      // Each case pins one native wire body (subset). The OpenAI/local-llm
      // cases lock the relocation (placeholder, then one user message after
      // the tool run holding each call's images, joined by the next user
      // message; whole results in order when text follows an image; text-only
      // flatten). The Anthropic/Google cases lock the native inline-image
      // encode, batching and, on Google, the call ids and thought signatures.
      cases: t.cases.map((c) => ({
        name: c.name,
        request: toJson(c.request),
        nativeRequestSubset: toJson(c.nativeRequestSubset),
      })),
      ...(t.base64WireMarker !== undefined ? { base64WireMarker: t.base64WireMarker.source } : {}),
    });
    suites.push('tool-result-images');
  }

  if (f.toolCallSignature) {
    const s = f.toolCallSignature;
    writeJson(join(dir, 'tool-call-signature.json'), {
      provider,
      suite: 'tool-call-signature',
      // READ: `nativeResponse`'s functionCall sibling `thoughtSignature` decodes
      // to `expectedToolCalls[].signature`. WRITE: `request`'s signed assistant
      // tool call re-emits the sibling — `nativeRequestSubset` pins it (fixed
      // point). Signature is verbatim base64, no decode.
      request: toJson(s.request),
      nativeRequestSubset: toJson(s.nativeRequestSubset),
      nativeResponse: toJson(s.nativeResponse),
      expectedToolCalls: toJson(s.expectedToolCalls),
    });
    suites.push('tool-call-signature');
  }

  if (f.video) {
    const v = f.video;
    writeJson(join(dir, 'video.json'), {
      provider,
      suite: 'video',
      // Each case pins one native wire body (subset): `bytes_video` proves the
      // inline-video `inlineData { mimeType, data(base64) }` encode (+
      // base64WireMarker), `url_video` proves the `fileData { mimeType, fileUri }`
      // encode. Video is Google-only (the only native video-input codec); every
      // other codec's rejection is a per-language unit test, not a vector.
      cases: v.cases.map((c) => ({
        name: c.name,
        request: toJson(c.request),
        nativeRequestSubset: toJson(c.nativeRequestSubset),
      })),
      ...(v.base64WireMarker !== undefined ? { base64WireMarker: v.base64WireMarker.source } : {}),
    });
    suites.push('video');
  }

  writeJson(join(dir, 'index.json'), { provider, suites });
  return suites;
}

// ── JSON-Schema strict-patch goldens ──────────────────────────────────────
// The single highest-fidelity risk in the port: the Rust schemars +
// strict-patcher must reproduce these exact outputs. Each golden records the
// post-`z.toJSONSchema` INPUT (the schema fed into the strip/check/patch
// transform) and the EXPECTED post-strict-patch output + `strictCompatible`
// flag. The Rust strict-patcher consumes `input` and must produce `expected`
// byte-for-byte (the transform is generator-independent — see VECTORS.md).
interface SchemaCase {
  readonly name: string;
  readonly description: string;
  readonly schema: ZodTypeAny;
}

const SCHEMA_CASES: readonly SchemaCase[] = [
  {
    name: 'closed_object_single_prop',
    description: 'Closed object → additionalProperties:false + required lists the property.',
    schema: z.object({ city: z.string() }),
  },
  {
    name: 'closed_object_two_props',
    description: 'required auto-populated with every property name, in declaration order.',
    schema: z.object({ city: z.string(), country: z.string() }),
  },
  {
    name: 'city_info',
    description: 'The structured-output fixture schema shared by every provider.',
    schema: z.object({ city: z.string(), population: z.number() }),
  },
  {
    name: 'nested_objects',
    description: 'Recurses into nested object schemas — every level gets additionalProperties:false.',
    schema: z.object({
      user: z.object({
        name: z.string(),
        address: z.object({ street: z.string() }),
      }),
    }),
  },
  {
    name: 'array_of_objects',
    description: 'Recurses into array item schemas.',
    schema: z.object({ items: z.array(z.object({ id: z.string() })) }),
  },
  {
    name: 'open_record',
    description: 'z.record → additionalProperties:<schema>; strict-incompatible (not patched).',
    schema: z.record(z.string(), z.string()),
  },
  {
    name: 'default_value',
    description: '.default() is always in the parsed output, so it is required; default preserved.',
    schema: z.object({ city: z.string(), unit: z.enum(['c', 'f']).default('c') }),
  },
  {
    name: 'optional_prop',
    description: '.optional() property; strict-incompatible, NOT silently promoted to required.',
    schema: z.object({ a: z.string(), b: z.string().optional() }),
  },
  {
    name: 'required_nullable_prop',
    description: 'The key is required, and its value can be a string or JSON null.',
    schema: z.object({ comment: z.string().nullable() }),
  },
  {
    name: 'discriminated_union',
    description: 'z.discriminatedUnion is written as anyOf (Zod writes oneOf, which strict modes refuse); each branch closed.',
    schema: z.object({
      shape: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('circle'), radius: z.number() }),
        z.object({ kind: z.literal('square'), side: z.number() }),
      ]),
    }),
  },
  {
    name: 'intersection_merged_object',
    description: 'z.intersection of two objects merges into one closed object → strict-compatible.',
    schema: z.intersection(z.object({ a: z.string() }), z.object({ b: z.number() })),
  },
  {
    name: 'intersection_allof',
    description: 'z.intersection that cannot merge emits allOf; strict mode has no AND combinator → incompatible.',
    schema: z.object({ code: z.intersection(z.string().min(1), z.string().max(5)) }),
  },
];

function recursiveNodeSchema(): ZodTypeAny {
  type Node = { value: string; children: Node[] };
  const nodeSchema: z.ZodType<Node> = z.lazy(() =>
    z.object({ value: z.string(), children: z.array(nodeSchema) })
  );
  return nodeSchema;
}

function exportSchemaGoldens(): number {
  const cases = [
    ...SCHEMA_CASES.map((c) => ({ ...c, schema: c.schema })),
    {
      name: 'recursive_ref',
      description: 'z.lazy self-reference ($ref: "#"); strict mode rejects recursive refs → incompatible.',
      schema: recursiveNodeSchema(),
    },
  ];

  const goldens = cases.map(({ name, description, schema }) => {
    // INPUT: the raw z.toJSONSchema output, exactly as it enters the
    // strip/check/patch transform (openApi3 target, matching the patcher).
    const input = zodToRawJsonSchema(schema);
    // EXPECTED: the full strict-patch result.
    const { jsonSchema, strictCompatible } = zodToStrictJsonSchema(schema);
    return {
      name,
      description,
      input: toJson(input),
      expected: { jsonSchema: toJson(jsonSchema), strictCompatible },
    };
  });

  // Hand-authored, generator-agnostic patcher vectors. z.toJSONSchema
  // already emits closed objects, so the `cases` above can't exercise the
  // patcher's add-`additionalProperties:false` / merge-`required` branches.
  // These OPEN inputs (the shape `schemars` produces — required listed, but
  // no `additionalProperties`) are fed through the REAL TS transform so the
  // recorded `expected` is authoritative, not hand-computed. This is the
  // direct contract for the Rust strict-patcher.
  const PATCHER_INPUTS: ReadonlyArray<{ name: string; description: string; input: Record<string, unknown> }> = [
    {
      name: 'open_object_gets_additional_properties_false',
      description: 'Complete `required`, no `additionalProperties` (schemars shape) → patcher adds false.',
      input: {
        type: 'object',
        properties: { city: { type: 'string' }, country: { type: 'string' } },
        required: ['city', 'country'],
      },
    },
    {
      name: 'open_nested_objects_closed_recursively',
      description: 'Nested objects without `additionalProperties` → every level closed.',
      input: {
        type: 'object',
        properties: {
          user: {
            type: 'object',
            properties: { name: { type: 'string' }, address: { type: 'object', properties: { street: { type: 'string' } }, required: ['street'] } },
            required: ['name', 'address'],
          },
        },
        required: ['user'],
      },
    },
    {
      name: 'open_array_items_closed',
      description: 'Array of open objects → item schema closed.',
      input: {
        type: 'object',
        properties: { items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } } },
        required: ['items'],
      },
    },
    {
      name: 'top_level_dollar_schema_stripped',
      description: 'Top-level `$schema` removed (OpenAI strict rejects unknown root keys).',
      input: {
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        properties: { x: { type: 'string' } },
        required: ['x'],
      },
    },
    {
      name: 'partial_required_is_incompatible',
      description: '`required` missing a property → strict-incompatible; NOT patched (no silent promotion).',
      input: {
        type: 'object',
        properties: { a: { type: 'string' }, b: { type: 'string' } },
        required: ['a'],
      },
    },
    {
      name: 'additional_properties_true_is_incompatible',
      description: '`additionalProperties:true` → strict-incompatible; left untouched.',
      input: {
        type: 'object',
        properties: { x: { type: 'string' } },
        required: ['x'],
        additionalProperties: true,
      },
    },
    {
      name: 'ref_sibling_is_incompatible',
      description: '`$ref` alongside other keys → strict-incompatible; left untouched.',
      input: { $ref: '#/$defs/Thing', description: 'a thing' },
    },
  ];

  const patcherCases = PATCHER_INPUTS.map(({ name, description, input }) => {
    const { jsonSchema, strictCompatible } = strictPatchJsonSchema(input);
    return { name, description, input: toJson(input), expected: { jsonSchema: toJson(jsonSchema), strictCompatible } };
  });

  writeJson(join(VECTORS_DIR, 'json-schema', 'strict-patch.json'), {
    note: 'JSON-Schema strict-patch goldens. See conformance/VECTORS.md.',
    // End-to-end goldens: equivalent type → z.toJSONSchema → strict-patch.
    // The Rust schemars+patcher must reproduce each `expected.jsonSchema`.
    cases: goldens,
    // Generator-agnostic pure-transform vectors: feed `input` to the Rust
    // strict-patcher; it must emit `expected` byte-for-byte.
    patcherCases,
  });
  return goldens.length + patcherCases.length;
}

// The TypeScript host store is compiled-only.
function exportConfigStoreGolden(): void {
  const config = validateConfig(narrowConfigShape({
    server: {
      port: 4000,
      masterKeyVerifier: 'hmac1:v1:1f2e3d4c5b6a798807162534435261708f9e0d1c2b3a49586776859403a2b1c0',
    },
    upstreamErrorMessages: true,
  }, 'config-store-golden'));
  writeJson(join(VECTORS_DIR, 'ts-compiled', 'config-store', 'store-v2.json'), {
    note: 'TypeScript compiled host store fixed point. Auth settings and credential bindings remain independent of compiled authoring. Dummy secrets.',
    stored: { config: toJson(config) },
    expected: {
      serverPort: config.server.port,
      serverMasterKeyVerifier: config.server.masterKeyVerifier,
      upstreamErrorMessages: config.upstreamErrorMessages,
    },
  });
}

// ── Master-key rotation golden ────────────────────────────────────
// An INPUT→EXPECTED transform vector in the `narrow-normalization-v2.json`
// style, not a fixed point: the input carries the OLD verifier and the expected
// output carries the new one.
//
// WHAT IT LOCKS, and why a vector rather than a per-port test: the acceptance
// criterion for `master-key rotate` is mostly a NEGATIVE — that nothing except
// `server.masterKeyVerifier` changes. A deep-equal against an authoritative
// expected document is the only cheap way to state "and nothing else moved" once
// per language instead of one assertion per field, and it catches the failures
// that matter (a re-sealed envelope, an advanced credential version) without any port having to think of them.
//
// FULLY DETERMINISTIC ACROSS LANGUAGES because the verifier is unsalted:
// `hmac1:v1:` + HMAC-SHA-256(root, key). The root is pinned IN THE VECTOR and
// threaded explicitly into `computeMasterKeyVerifier` here — never via
// `process.env`, which would make the emitted bytes depend on whichever machine
// ran the exporter.
//
// The behavioural half of rotate — confirm-mismatch aborts with no write,
// non-interactive fast-exit, no-store refusal, writer-conflict refusal —
// deliberately does NOT live here: all of it involves prompting, fs and locks,
// which are not expressible as a pure transform. Those are a REQUIRED test
// checklist in the port briefs instead.
function exportMasterKeyRotationGolden(): void {
  // A pinned, obviously-fake root. 64 hex chars, as `assertHexRoot` requires.
  const root = '5'.repeat(64);
  const oldKey = 'old-master-key-conformance';
  const newKey = 'new-master-key-conformance';
  const rootEnv = { TOKEDEX_VERIFIER_ROOT: root };

  // A v2 store with everything a rotate must NOT disturb: a sealed credential
  // envelope and a credential version. Dummy secrets throughout.
  const inputStored = {
    config: {
      server: { port: 4000, masterKeyVerifier: computeMasterKeyVerifier(oldKey, rootEnv) },
    },
    sealedKeys: {
      OPENAI_API_KEY: {
        schemaVersion: 1,
        ciphertext: 'Y2lwaGVydGV4dC1kdW1teQ',
        nonce: 'bm9uY2UtZHVtbXk',
        algorithm: 'AES-256-GCM',
        wrappedDek: 'd3JhcHBlZC1kZWstZHVtbXk',
        kekId: 'kek_conformance',
        kekVersion: 1,
        aad: { tenantId: 'local', credentialBindingId: 'OPENAI_API_KEY', providerSlot: 'openai/api-key', credentialVersion: 2, schemaVersion: 1 },
        createdAt: '2026-08-05T10:00:00.000Z',
        rewrappedAt: null,
      },
    },
    credentialVersions: { OPENAI_API_KEY: 2 },
  };

  // `expected` is computed through the REAL narrower, validator and rotate
  // transform — authoritative, not hand-written.
  const narrowed = validateConfig(narrowConfigShape(inputStored.config, 'master-key-rotation-golden'));
  const rotated = rotateMasterKeyVerifier(
    { config: narrowed },
    computeMasterKeyVerifier(newKey, rootEnv)
  );

  writeJson(join(VECTORS_DIR, 'ts-compiled', 'master-key-rotate', 'rotation.json'), {
    note:
      'Master-key rotation golden (INPUT→EXPECTED, NOT a fixed point). Each port asserts ' +
      'serialize(rotate(narrow(input.stored.config), computeMasterKeyVerifier(newKey, root))) deep-equals ' +
      'expected.config — i.e. that a rotate replaces server.masterKeyVerifier and changes NOTHING ELSE: ' +
      'sealedKeys, credentialVersions and server.port all ride through untouched. Then: verify(oldKey) against expected.config.server.' +
      'masterKeyVerifier must FAIL and verify(newKey) must PASS, both under `root`. The verifier is ' +
      'unsalted (hmac1:v1: + HMAC-SHA-256(root, key)), so every value here is reproducible in any ' +
      'language; `root` is pinned in this file and threaded explicitly, never read from the environment. ' +
      'Behavioural cases (confirm-mismatch aborts with no write, non-interactive fast-exit, no-store ' +
      'refusal, writer-conflict refusal) involve prompting/fs/locks and are a per-port test checklist, ' +
      'not vectors. Dummy secrets. See conformance/VECTORS.md.',
    root,
    oldKey,
    newKey,
    input: { stored: inputStored },
    expected: {
      config: toJson(rotated.config),
      masterKeyVerifier: rotated.config.server.masterKeyVerifier,
      // Restated as scalars so a port that only pins these still catches the
      // headline regression.
      oldKeyVerifies: false,
      newKeyVerifies: true,
    },
  });
}

// ── Access-token v2 golden ────────────────────────────────────────────────
// A CASE SET, so it is single-sourced here rather than restated per port. Every
// `expected`, checksum, preview and verifier is emitted through the real grammar
// and the real `hmac1` verifier; only the malformed inputs are built by hand, and
// each one recomputes its checksum where it can so the case fails for the reason
// its name gives rather than for a stale checksum.
//
// DETERMINISTIC. Minting draws random secrets, so the valid tokens are assembled
// from fixed parts instead: time-0 keyIds (ten leading zeros, the form the secret
// scanner allowlists for tests) and rotations of the base62 alphabet. The root is
// the gateway suite's pinned test root, written into the vector and threaded
// explicitly, never read from the environment.
function exportAccessTokenGolden(): void {
  const root = TEST_VERIFIER_ROOT;
  const rootEnv = { TOKEDEX_VERIFIER_ROOT: root };
  const secretAt = (offset: number): string => (BASE62_ALPHABET + BASE62_ALPHABET).slice(offset, offset + 43);
  const names: Readonly<Record<AccessTokenType, string>> = {
    ik: 'inference-key',
    mk: 'management-key',
    ss: 'session-secret',
    iv: 'invite-secret',
    rs: 'reset-secret',
  };
  const parts = ACCESS_TOKEN_TYPES.map((type, index) => ({
    type,
    keyId: `0000000000A1B2C3D4E5F6G7H${index + 1}`,
    secret: secretAt(index * 11),
  }));
  const valid = parts.map(({ type, keyId, secret }) => {
    const token = formatAccessToken(type, keyId, secret);
    const body = `tokedex_${type}_${keyId}_${secret}`;
    return {
      name: names[type],
      type,
      keyId,
      secret,
      crc32: crc32(body),
      checksum: accessTokenChecksum(body),
      token,
      preview: accessTokenPreview(type, keyId),
      verifier: computeVerifier(token, rootEnv),
    };
  });
  const tokenOf = (type: AccessTokenType): string => valid.find((entry) => entry.type === type)!.token;
  const ik = parts[0]!;
  // A body with a checksum computed over it, so only the named defect remains.
  const checksummed = (body: string): string => body + accessTokenChecksum(body);
  const flip = (token: string, index: number): string =>
    token.slice(0, index) + (token[index] === 'A' ? 'B' : 'A') + token.slice(index + 1);
  const swap = (token: string, index: number): string =>
    token.slice(0, index) + token[index + 1] + token[index] + token.slice(index + 2);

  const all = ACCESS_TOKEN_TYPES;
  const inputs: ReadonlyArray<{ readonly name: string; readonly token: string; readonly accept: readonly AccessTokenType[] }> = [
    ...ACCESS_TOKEN_TYPES.map((type) => ({ name: `${names[type]}-as-its-own-type`, token: tokenOf(type), accept: [type] })),
    ...ACCESS_TOKEN_TYPES.map((type) => ({ name: `${names[type]}-as-bearer`, token: tokenOf(type), accept: BEARER_TOKEN_TYPES })),
    { name: 'management-key-on-the-inference-plane', token: tokenOf('mk'), accept: ['ik'] },
    { name: 'inference-key-on-the-control-plane', token: tokenOf('ik'), accept: ['mk'] },
    { name: 'bad-checksum', token: flip(tokenOf('ik'), 86), accept: all },
    { name: 'substituted-secret-character', token: flip(tokenOf('ik'), 45), accept: all },
    { name: 'transposed-secret-characters', token: swap(tokenOf('ik'), 38), accept: all },
    { name: 'lowercase-key-id', token: checksummed(`tokedex_ik_${ik.keyId.toLowerCase()}_${ik.secret}`), accept: all },
    { name: 'key-id-with-excluded-crockford-letter', token: checksummed(`tokedex_ik_${ik.keyId.slice(0, 25)}U_${ik.secret}`), accept: all },
    { name: '86-characters', token: checksummed(`tokedex_ik_${ik.keyId}_${ik.secret.slice(0, 42)}`), accept: all },
    { name: '88-characters', token: checksummed(`tokedex_ik_${ik.keyId}_${ik.secret}z`), accept: all },
    { name: 'wrong-type-separator', token: checksummed(`tokedex-ik_${ik.keyId}_${ik.secret}`), accept: all },
    { name: 'wrong-key-id-separator', token: checksummed(`tokedex_ik_${ik.keyId}-${ik.secret}`), accept: all },
    { name: 'non-base62-secret', token: checksummed(`tokedex_ik_${ik.keyId}_${ik.secret.slice(0, 20)}-${ik.secret.slice(21)}`), accept: all },
    { name: 'unregistered-type', token: checksummed(`tokedex_zz_${ik.keyId}_${ik.secret}`), accept: all },
    { name: 'uppercase-prefix', token: checksummed(`TOKEDEX_IK_${ik.keyId}_${ik.secret}`), accept: all },
    { name: 'legacy-virtual-key', token: `tokedex_vk_${ik.keyId}_${ik.secret}`, accept: all },
    { name: 'trailing-newline', token: `${tokenOf('ik')}\n`, accept: all },
    { name: 'empty', token: '', accept: all },
  ];
  const cases = inputs.map(({ name, token, accept }) => ({
    name,
    token,
    accept,
    expected: parseAccessToken(token, accept),
    wellFormed: isWellFormedAccessToken(token),
    family: classifyAccessToken(token),
  }));

  writeJson(join(VECTORS_DIR, 'access-token', 'token-v2.json'), {
    note:
      'Access-token v2 grammar golden. A token is tokedex_<type>_<keyId>_<secret><checksum>, exactly 87 ASCII ' +
      'characters: a registered type, a 26-character uppercase Crockford ULID, 43 base62 characters and a ' +
      '6-character checksum. The checksum is CRC-32/ISO-HDLC (zlib crc32) of the ASCII bytes before it, ' +
      'base62-encoded big-endian over base62Alphabet and left-padded with "0" to 6 characters. Each port ' +
      'asserts parse(case.token, case.accept) == case.expected (null for every malformation, never a throw), ' +
      'isWellFormed(case.token) == case.wellFormed (parse under every registered type), and ' +
      'classify(case.token) == case.family (prefix-only routing: a registered type, "vk" or "other"). For each ' +
      'valid entry it asserts the checksum and crc32 of tokedex_<type>_<keyId>_<secret>, the preview, and ' +
      'verifier == "hmac1:v1:" + hex(HMAC-SHA-256(root, token)). Session, invite and reset secrets (ss, iv, rs) ' +
      'parse only where the caller accepts their type, never as bearers (bearerTypes). Tokens use time-0 keyIds, ' +
      'the form testAllowlistPattern exempts from scannerPattern. Synthetic values. See conformance/VECTORS.md.',
    root,
    length: 87,
    types: ACCESS_TOKEN_TYPES,
    bearerTypes: BEARER_TOKEN_TYPES,
    base62Alphabet: BASE62_ALPHABET,
    scannerPattern: ACCESS_TOKEN_SCANNER_PATTERN,
    testAllowlistPattern: ACCESS_TOKEN_TEST_ALLOWLIST_PATTERN,
    checksumCheck: { input: '123456789', crc32: crc32('123456789'), checksum: accessTokenChecksum('123456789') },
    valid,
    cases,
  });
}

// Status pins the credential-name union and compiled group inventory without
// decrypting credentials.
function exportGatewayStatusGolden(): void {
  const inputStored = {
    config: {
      server: { port: 4000, masterKeyVerifier: 'hmac1:v1:1f2e3d4c5b6a798807162534435261708f9e0d1c2b3a49586776859403a2b1c0' },
    },
    // Insertion order is deliberately NOT sorted: the expected `keyNames` proves
    // the sort rather than echoing the map's order.
    sealedKeys: {
      OPENAI_API_KEY: {
        schemaVersion: 1,
        ciphertext: 'Y2lwaGVydGV4dC1kdW1teQ',
        nonce: 'bm9uY2UtZHVtbXk',
        algorithm: 'AES-256-GCM',
        wrappedDek: 'd3JhcHBlZC1kZWstZHVtbXk',
        kekId: 'kek_conformance',
        kekVersion: 1,
        aad: { tenantId: 'local', credentialBindingId: 'OPENAI_API_KEY', providerSlot: 'openai/api-key', credentialVersion: 2, schemaVersion: 1 },
        createdAt: '2026-08-05T10:00:00.000Z',
        rewrappedAt: null,
      },
      ANTHROPIC_API_KEY: {
        schemaVersion: 1,
        ciphertext: 'Y2lwaGVydGV4dC1kdW1teS0y',
        nonce: 'bm9uY2UtZHVtbXktMg',
        algorithm: 'AES-256-GCM',
        wrappedDek: 'd3JhcHBlZC1kZWstZHVtbXktMg',
        kekId: 'kek_conformance',
        kekVersion: 1,
        aad: { tenantId: 'local', credentialBindingId: 'ANTHROPIC_API_KEY', providerSlot: 'anthropic/api-key', credentialVersion: 1, schemaVersion: 1 },
        createdAt: '2026-08-05T10:00:00.000Z',
        rewrappedAt: null,
      },
    },
    credentialVersions: { OPENAI_API_KEY: 2, ANTHROPIC_API_KEY: 1 },
  };

  // `expected` is computed through the REAL narrower, validator and status
  // summarizer — authoritative, not hand-written.
  const narrowed = validateConfig(narrowConfigShape(inputStored.config, 'gateway-status-golden'));
  const state = {
    config: narrowed,
    sealedKeys: inputStored.sealedKeys,
    credentialVersions: inputStored.credentialVersions,
  } as unknown as StoreState;

  writeJson(join(VECTORS_DIR, 'ts-compiled', 'gateway-status', 'status.json'), {
    note: 'TypeScript compiled status. Credential names are the sorted sealed bindings; groups are absent until compiled authoring is initialized. No secret values enter the DTO.',
    input: { stored: inputStored },
    expected: { status: toJson(summarizeGatewayStatus(state)) },
  });
}

// ── Observability console OTLP env golden ───────────────────────────────────
type ConsoleOtlpCase = {
  readonly name: string;
  readonly env: Readonly<Record<string, string>>;
  readonly expected: {
    readonly name: 'tokedex-console';
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
  } | null;
};

const CONSOLE_OTLP_INGEST_TOKEN_HEADER = 'x-tokedex-console-otlp-ingest-token';

function normalizeConsoleOtlpTraceEndpoint(endpoint: string): string {
  const trimmed = endpoint.replace(/\/+$/, '');
  if (trimmed.endsWith('/api/otel/v1/traces')) {
    return `${trimmed.slice(0, -'/api/otel/v1/traces'.length)}/v1/traces`;
  }
  if (trimmed.endsWith('/v1/traces')) return trimmed;
  if (trimmed.endsWith('/api/otel')) return `${trimmed.slice(0, -'/api/otel'.length)}/v1/traces`;
  if (trimmed.endsWith('/otel')) return `${trimmed}/v1/traces`;
  return `${trimmed}/v1/traces`;
}

function expectedConsoleOtlpConfig(env: Readonly<Record<string, string>>): ConsoleOtlpCase['expected'] {
  const consoleUrl = env['TOKEDEX_CONSOLE_OTLP_ENDPOINT'] ?? env['TOKEDEX_CONSOLE_URL'];
  if (consoleUrl === undefined || consoleUrl === '') return null;
  const token = env['TOKEDEX_CONSOLE_OTLP_INGEST_TOKEN']?.trim();
  return {
    name: 'tokedex-console',
    url: normalizeConsoleOtlpTraceEndpoint(consoleUrl),
    headers: token === undefined || token === '' ? {} : { [CONSOLE_OTLP_INGEST_TOKEN_HEADER]: token },
  };
}

function consoleOtlpCase(name: string, env: Readonly<Record<string, string>>): ConsoleOtlpCase {
  return { name, env, expected: expectedConsoleOtlpConfig(env) };
}

function exportObservabilityConsoleOtlpGolden(): void {
  const cases = [
    consoleOtlpCase('no-console-env', {}),
    consoleOtlpCase('console-url-base-with-token', {
      TOKEDEX_CONSOLE_URL: 'http://console.test',
      TOKEDEX_CONSOLE_OTLP_INGEST_TOKEN: ' console-token ',
    }),
    consoleOtlpCase('console-url-trailing-slash', {
      TOKEDEX_CONSOLE_URL: 'http://console.test/',
    }),
    consoleOtlpCase('console-url-v1-traces-is-preserved', {
      TOKEDEX_CONSOLE_URL: 'http://console.test/v1/traces',
    }),
    consoleOtlpCase('console-url-otel-suffix', {
      TOKEDEX_CONSOLE_URL: 'http://console.test/otel',
    }),
    consoleOtlpCase('console-url-legacy-api-otel', {
      TOKEDEX_CONSOLE_URL: 'http://console.test/api/otel',
    }),
    consoleOtlpCase('console-url-legacy-api-otel-traces', {
      TOKEDEX_CONSOLE_URL: 'http://console.test/api/otel/v1/traces',
    }),
    consoleOtlpCase('explicit-console-otlp-endpoint-wins', {
      TOKEDEX_CONSOLE_URL: 'http://console.test',
      TOKEDEX_CONSOLE_OTLP_ENDPOINT: 'https://collector.test/v1/traces',
    }),
    consoleOtlpCase('empty-explicit-endpoint-disables-console-fallback', {
      TOKEDEX_CONSOLE_URL: 'http://console.test',
      TOKEDEX_CONSOLE_OTLP_ENDPOINT: '',
    }),
    consoleOtlpCase('blank-token-is-omitted', {
      TOKEDEX_CONSOLE_URL: 'http://console.test',
      TOKEDEX_CONSOLE_OTLP_INGEST_TOKEN: '   ',
    }),
  ];

  writeJson(join(VECTORS_DIR, 'observability', 'console-otlp.json'), {
    note:
      'Console OTLP environment conformance golden. Generated from the TypeScript ' +
      'normalization rules in packages/_test-suite/src/export-conformance.ts.',
    tokenHeader: CONSOLE_OTLP_INGEST_TOKEN_HEADER,
    cases,
  });
}

// ── Observability OTLP behavior golden ─────────────────────────────────────
// Behavioral conformance is intentionally scoped to the stable cross-language
// contract: one privacy-bounded request_start + response emits one successful
// OTLP span with shared GenAI and tokedex metadata. It does not pin clock-
// derived span timings or SDK language/name fields, which are implementation-
// specific.
function exportObservabilityOtlpBehaviorGolden(): void {
  writeJson(join(VECTORS_DIR, 'observability', 'otlp-behavior.json'), {
    note:
      'OTLP observability behavior conformance golden. Each implementation ' +
      'must synthesize the listed sink events, export one span, and match the ' +
      'expected resource/span attributes while keeping forbidden payload text out. ' +
      'Generated from the TypeScript canonical contract in packages/_test-suite/src/export-conformance.ts.',
    cases: [
      {
        name: 'direct-success-metadata-only',
        serviceName: 'tokedex-conformance',
        now: '2026-06-01T00:00:01.000Z',
        context: {
          endpoint: 'direct',
          trajectoryId: 'traj_conformance',
          traceId: '0123456789abcdef0123456789abcdef',
          projectId: 'proj_conformance',
          projectName: 'Conformance project',
          tags: ['conformance', 'direct'],
          keyHash: 'key_conformance',
          keyLabel: 'conformance key',
        },
        requestStart: {
          requestId: 'req_conformance',
          provider: 'openai',
          model: 'gpt-4o-mini',
          startedAt: '2026-06-01T00:00:00.000Z',
          routeTags: ['prod', 'conformance'],
          requestSummary: {
            messageCount: 1,
            hasTools: false,
            hasImages: false,
            hasReasoning: false,
          },
        },
        response: {
          requestId: 'req_conformance',
          provider: 'openai',
          model: 'gpt-4o-mini',
          durationMs: 1000,
          finishReason: 'stop',
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            totalTokens: 15,
            cachedInputTokens: 2,
            cacheCreationInputTokens: 1,
            reasoningOutputTokens: 3,
            imageInputTokens: 4,
            audioInputTokens: 5,
          },
        },
        expected: {
          spanName: 'llm openai/gpt-4o-mini',
          statusCode: 1,
          resourceAttributes: {
            'service.name': { stringValue: 'tokedex-conformance' },
          },
          attributes: {
            'gen_ai.operation.name': { stringValue: 'chat' },
            'gen_ai.provider.name': { stringValue: 'openai' },
            'gen_ai.system': { stringValue: 'openai' },
            'gen_ai.request.model': { stringValue: 'gpt-4o-mini' },
            'gen_ai.response.model': { stringValue: 'gpt-4o-mini' },
            'gen_ai.usage.input_tokens': { intValue: '10' },
            'gen_ai.usage.output_tokens': { intValue: '5' },
            'gen_ai.usage.cache_read.input_tokens': { intValue: '2' },
            'gen_ai.usage.cache_creation.input_tokens': { intValue: '1' },
            'gen_ai.usage.reasoning.output_tokens': { intValue: '3' },
            'gen_ai.usage.total_tokens': { intValue: '15' },
            'tokedex.endpoint': { stringValue: 'direct' },
            'tokedex.provider': { stringValue: 'openai' },
            'tokedex.model': { stringValue: 'gpt-4o-mini' },
            'tokedex.request.id': { stringValue: 'req_conformance' },
            'tokedex.trajectory_id': { stringValue: 'traj_conformance' },
            'tokedex.trace_id': { stringValue: '0123456789abcdef0123456789abcdef' },
            'tokedex.project.id': { stringValue: 'proj_conformance' },
            'tokedex.project.name': { stringValue: 'Conformance project' },
            'tokedex.key.hash': { stringValue: 'key_conformance' },
            'tokedex.key.label': { stringValue: 'conformance key' },
            'tokedex.tags': {
              arrayValue: {
                values: [{ stringValue: 'prod' }, { stringValue: 'conformance' }, { stringValue: 'direct' }],
              },
            },
            'tokedex.request.message_count': { intValue: '1' },
            'tokedex.request.has_tools': { boolValue: false },
            'tokedex.request.has_images': { boolValue: false },
            'tokedex.request.has_reasoning': { boolValue: false },
            'tokedex.usage.input_tokens': { intValue: '10' },
            'tokedex.usage.output_tokens': { intValue: '5' },
            'tokedex.usage.non_cached_input_tokens': { intValue: '7' },
            'tokedex.usage.cached_input_tokens': { intValue: '2' },
            'tokedex.usage.cache_creation_input_tokens': { intValue: '1' },
            'tokedex.usage.total_tokens': { intValue: '15' },
            'tokedex.usage.image_input_tokens': { intValue: '4' },
            'tokedex.usage.audio_input_tokens': { intValue: '5' },
            'tokedex.duration_ms': { intValue: '1000' },
            'tokedex.finish_reason': { stringValue: 'stop' },
            'gen_ai.response.finish_reasons': {
              arrayValue: {
                values: [{ stringValue: 'stop' }],
              },
            },
          },
          absentAttributes: [
            'gen_ai.input.messages',
            'gen_ai.output.messages',
            'openinference.span.kind',
            'llm.system',
            'llm.token_count.prompt',
            'llm.token_count.total',
          ],
        },
        forbiddenPayloadSubstrings: ['do-not-leak', 'secret prompt'],
      },
      {
        // A count the provider did not report is left out of the span rather than
        // sent as 0, while one it reported as 0 stays: this provider reported a
        // cache read of none and said nothing of cache writes or reasoning.
        name: 'direct-success-unreported-counts-left-out',
        serviceName: 'tokedex-conformance',
        now: '2026-06-01T00:00:01.000Z',
        context: {
          endpoint: 'direct',
          trajectoryId: 'traj_unreported',
        },
        requestStart: {
          requestId: 'req_unreported',
          provider: 'openai',
          model: 'gpt-4o-mini',
          startedAt: '2026-06-01T00:00:00.000Z',
          requestSummary: {
            messageCount: 1,
            hasTools: false,
            hasImages: false,
            hasReasoning: false,
          },
        },
        response: {
          requestId: 'req_unreported',
          provider: 'openai',
          model: 'gpt-4o-mini',
          durationMs: 1000,
          finishReason: 'stop',
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            totalTokens: 15,
            cachedInputTokens: 0,
          },
        },
        expected: {
          spanName: 'llm openai/gpt-4o-mini',
          statusCode: 1,
          resourceAttributes: {
            'service.name': { stringValue: 'tokedex-conformance' },
          },
          attributes: {
            'gen_ai.usage.input_tokens': { intValue: '10' },
            'gen_ai.usage.output_tokens': { intValue: '5' },
            'gen_ai.usage.cache_read.input_tokens': { intValue: '0' },
            'gen_ai.usage.total_tokens': { intValue: '15' },
            'tokedex.usage.input_tokens': { intValue: '10' },
            'tokedex.usage.output_tokens': { intValue: '5' },
            'tokedex.usage.non_cached_input_tokens': { intValue: '10' },
            'tokedex.usage.cached_input_tokens': { intValue: '0' },
            'tokedex.usage.total_tokens': { intValue: '15' },
          },
          absentAttributes: [
            'gen_ai.usage.cache_creation.input_tokens',
            'gen_ai.usage.reasoning.output_tokens',
            'tokedex.usage.cache_creation_input_tokens',
            'tokedex.usage.image_input_tokens',
            'tokedex.usage.audio_input_tokens',
          ],
        },
        forbiddenPayloadSubstrings: [],
      },
    ],
  });
}

// ── Observability default-enablement golden ──────────────────────
// The global observability master switch: default-ON plus the house
// feature-toggle precedence (built-in default < config file < `TOKEDEX_*` env).
// Every `expected` comes out of the real resolver, so the goldens cannot drift.
type ObservabilityEnablementCase = {
  readonly name: string;
  readonly env: Readonly<Record<string, string>>;
  // `null` means the config key is ABSENT (TS undefined / Rust None / Python
  // None) — NOT the boolean false. The distinction is the whole point of the
  // `config` vs `default` source tag.
  readonly configEnabled: boolean | null;
  readonly expected: {
    readonly enabled: boolean;
    readonly source: 'env' | 'config' | 'default';
    readonly warns?: boolean;
  };
};

function observabilityEnablementCase(
  name: string,
  env: Readonly<Record<string, string>>,
  configEnabled: boolean | null
): ObservabilityEnablementCase {
  const resolved = resolveObservabilityEnabled(env, configEnabled ?? undefined);
  // The warning is a COUNT assertion, not a text one (messages are not
  // cross-language stable) — so the golden records only whether one is emitted.
  const warns = observabilityEnvWarning(env) !== undefined;
  return {
    name,
    env,
    configEnabled,
    expected: { enabled: resolved.enabled, source: resolved.source, ...(warns ? { warns: true } : {}) },
  };
}

function exportObservabilityDefaultEnablementGolden(): void {
  const cases: ReadonlyArray<ObservabilityEnablementCase> = [
    observabilityEnablementCase('fresh-default-no-env-no-config', {}, null),
    observabilityEnablementCase('config-false-opts-out', {}, false),
    observabilityEnablementCase('config-true-is-explicit-on', {}, true),
    observabilityEnablementCase('env-falsy-opts-out', { [OBSERVABILITY_ENV_VAR]: '0' }, null),
    observabilityEnablementCase('env-falsy-overrides-config-true', { [OBSERVABILITY_ENV_VAR]: 'false' }, true),
    observabilityEnablementCase('env-truthy-overrides-config-false', { [OBSERVABILITY_ENV_VAR]: 'on' }, false),
    observabilityEnablementCase('alias-env-falsy-still-works', { [OBSERVABILITY_ENV_VAR_ALIAS]: 'off' }, null),
    observabilityEnablementCase(
      'canonical-env-wins-over-alias',
      { [OBSERVABILITY_ENV_VAR]: '1', [OBSERVABILITY_ENV_VAR_ALIAS]: '0' },
      null
    ),
    observabilityEnablementCase('empty-env-falls-through-to-config', { [OBSERVABILITY_ENV_VAR]: '' }, false),
    observabilityEnablementCase('whitespace-env-falls-through-to-default', { [OBSERVABILITY_ENV_VAR]: '   ' }, null),
    observabilityEnablementCase('padded-env-value-is-trimmed', { [OBSERVABILITY_ENV_VAR]: '  TRUE  ' }, null),
    observabilityEnablementCase('unrecognized-env-value-disables-and-warns', { [OBSERVABILITY_ENV_VAR]: 'treu' }, true),
  ];

  writeJson(join(VECTORS_DIR, 'observability', 'default-enablement.json'), {
    note:
      'Global observability enablement conformance golden. Locks the default-ON resolution and the ' +
      'built-in default < config file < TOKEDEX_* env precedence for the observability master switch. ' +
      '`configEnabled: null` means the config key is ABSENT (TS undefined / Rust None / Python None) — NOT the ' +
      'boolean false. Each port asserts resolveObservabilityEnabled(case.env, case.configEnabled) deep-equals ' +
      'case.expected. `truthy`/`falsy` pin the accepted boolean tokens; an unrecognized non-empty env value ' +
      'resolves to enabled=false and MUST emit exactly one startup warning. Generated from the TypeScript ' +
      'canonical resolver in packages/_test-suite/src/export-conformance.ts. See conformance/VECTORS.md.',
    envVar: OBSERVABILITY_ENV_VAR,
    envVarAlias: OBSERVABILITY_ENV_VAR_ALIAS,
    configKey: 'server.observability.enabled',
    truthy: ['1', 'true', 'yes', 'on'],
    falsy: ['0', 'false', 'no', 'off'],
    cases,
  });
}

// ── Observability per-request opt-out golden ─────────────────────
// The request surface: the tri-state `x-tokedex-trace` header against the resolved
// global switch, and what each outcome actually records. `traceEnabled` comes
// from the gateway's real resolution; `recordSpan` / `recordTimeline` are read
// off the REAL recorder's sink/observer gates (an opted-out request gets
// neither, so the core router sees empty arrays).
type ObservabilityRequestOptOutCase = {
  readonly name: string;
  readonly globalEnabled: boolean;
  readonly traceByDefault: boolean;
  readonly headers: Readonly<Record<string, string>>;
  readonly serverTextCapture?: boolean;
  readonly expected: {
    readonly traceEnabled: boolean;
    readonly recordSpan: boolean;
    readonly recordTimeline: boolean;
    readonly captureText: boolean;
  };
};

const OPT_OUT_RECORDER = createObservabilityRecorder({ otelDrains: [] });

function observabilityRequestOptOutCase(
  name: string,
  globalEnabled: boolean,
  traceByDefault: boolean,
  headers: Readonly<Record<string, string>>,
  serverTextCapture?: boolean
): ObservabilityRequestOptOutCase {
  const decision = resolveRequestTrace(
    {
      trace: headers['x-tokedex-trace'],
      traceEnabled: headers['x-tokedex-trace-enabled'],
      traceText: headers['x-tokedex-trace-text'],
    },
    traceByDefault,
    globalEnabled
  );
  const context = {
    endpoint: 'chat_completions',
    traceEnabled: decision.traceEnabled,
    captureText: decision.captureText,
  } as const;
  // Global OFF suppresses the recorder wholesale in the gateway, exactly as the
  // per-request opt-out suppresses its sink/observer — both must record nothing.
  const recordSpan = globalEnabled && OPT_OUT_RECORDER.sinkFor(context) !== undefined;
  const recordTimeline = globalEnabled && OPT_OUT_RECORDER.observerFor?.(context) !== undefined;
  // Text needs BOTH switches AND a recorded span: observation never widens what
  // content is stored.
  const captureText = recordSpan && decision.captureText && serverTextCapture === true;
  return {
    name,
    globalEnabled,
    traceByDefault,
    headers,
    ...(serverTextCapture !== undefined ? { serverTextCapture } : {}),
    expected: { traceEnabled: decision.traceEnabled, recordSpan, recordTimeline, captureText },
  };
}

function exportObservabilityRequestOptOutGolden(): void {
  const cases: ReadonlyArray<ObservabilityRequestOptOutCase> = [
    observabilityRequestOptOutCase('fresh-default-no-header-observes', true, true, {}),
    observabilityRequestOptOutCase('per-trace-falsy-records-nothing', true, true, { 'x-tokedex-trace': 'false' }),
    observabilityRequestOptOutCase('per-trace-falsy-alias-header', true, true, { 'x-tokedex-trace-enabled': 'off' }),
    observabilityRequestOptOutCase('per-trace-truthy-is-a-noop-when-on', true, true, { 'x-tokedex-trace': '1' }),
    observabilityRequestOptOutCase('unrecognized-header-uses-the-default', true, true, { 'x-tokedex-trace': 'maybe' }),
    observabilityRequestOptOutCase('padded-header-value-is-trimmed', true, true, { 'x-tokedex-trace': '  FALSE ' }),
    observabilityRequestOptOutCase('canonical-header-wins-over-alias', true, true, {
      'x-tokedex-trace': 'false',
      'x-tokedex-trace-enabled': 'true',
    }),
    // Header aliasing is by FIRST VALID TOKEN, not by presence (unlike the env
    // vars): an unrecognized canonical value falls through to the alias. Pinned
    // under `traceByDefault: false` so the outcome discriminates — the alias's
    // `true` observes, where falling through to the default would record nothing.
    observabilityRequestOptOutCase('unrecognized-canonical-falls-through-to-alias', true, false, {
      'x-tokedex-trace': 'maybe',
      'x-tokedex-trace-enabled': 'true',
    }),
    // A PAIR, deliberately: together they are the only thing in this golden that
    // distinguishes the per-app default from the global switch. Under
    // `traceByDefault: false` a truthy header still opts back in; under
    // `globalEnabled: false` it is ignored (see the global-off case below).
    observabilityRequestOptOutCase('per-app-default-off-records-nothing', true, false, {}),
    observabilityRequestOptOutCase('per-app-default-off-header-opts-back-in', true, false, { 'x-tokedex-trace': 'true' }),
    observabilityRequestOptOutCase('global-off-records-nothing', false, false, {}),
    observabilityRequestOptOutCase('global-off-truthy-header-cannot-force-on', false, false, { 'x-tokedex-trace': 'true' }),
    // The last cell of the hard-floor matrix: a falsy header under a global
    // opt-out AGREES with the floor, so it is redundant rather than conflicting.
    // Pinned so "nothing recorded" is proven for all four cells, not inferred for
    // the one where the two switches happen to point the same way.
    observabilityRequestOptOutCase('global-off-falsy-header-changes-nothing', false, false, { 'x-tokedex-trace': 'false' }),
    observabilityRequestOptOutCase('text-header-alone-does-not-capture', true, true, { 'x-tokedex-trace-text': 'true' }, false),
    observabilityRequestOptOutCase('text-capture-needs-both-switches', true, true, { 'x-tokedex-trace-text': 'true' }, true),
    observabilityRequestOptOutCase(
      'opt-out-beats-text-capture',
      true,
      true,
      { 'x-tokedex-trace': 'false', 'x-tokedex-trace-text': 'true' },
      true
    ),
  ];

  writeJson(join(VECTORS_DIR, 'observability', 'request-opt-out.json'), {
    note:
      'Per-request observability opt-out conformance golden. Locks the tri-state x-tokedex-trace resolution ' +
      'against the resolved global switch, and what each outcome records. `recordSpan` = a metadata span is ' +
      'exported for the request; `recordTimeline` = lifecycle trace events / the emitted-tool-call metric are ' +
      'recorded; `captureText` = prompt/response/tool/error TEXT is persisted. Global OFF is a HARD FLOOR: a ' +
      'truthy x-tokedex-trace cannot re-enable recording. Text capture is INDEPENDENT and never turned on by ' +
      'observation. Generated from the TypeScript canonical request-surface in ' +
      'packages/_test-suite/src/export-conformance.ts. See conformance/VECTORS.md.',
    header: 'x-tokedex-trace',
    headerAlias: 'x-tokedex-trace-enabled',
    textHeader: 'x-tokedex-trace-text',
    truthy: ['1', 'true', 'yes', 'on'],
    falsy: ['0', 'false', 'no', 'off'],
    cases,
  });
}

// ── Observability read-DTO golden (DASH0 read contract) ─────────────────────
// Language-neutral wire-shape golden for `/observability/v1/*` responses. Every `response`
// below is typed as the shipped DTO, so this file fails to compile if a golden
// drifts from the contract in observability-dto.ts. Covers: TraceListResponse
// (required summary, page.next, capture-off rows), TraceDetail (capture-off vs
// capture-on), the bounded SpanError (structured always, message capture-gated),
// UsageRollupResponse (every groupBy + summary), StoreStatus (ok/degraded/
// disabled), the code/type sanitizer boundary, and invalid negatives.

// Fill a full TokenTotals from a partial (unset token fields are 0).
function tokenTotals(partial: Partial<TokenTotals> = {}): TokenTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    nonCachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    ...partial,
  };
}

function exportObservabilityReadDtoGolden(): void {
  const traceList: TraceListResponse = {
    object: 'list',
    data: [
      {
        id: 'trc_ok',
        traceId: '0123456789abcdef0123456789abcdef',
        title: 'research agent run',
        status: 'ok',
        agentName: 'researcher',
        projectId: 'proj_alpha',
        projectName: 'Alpha',
        endpoint: 'chat_completions',
        providers: ['openai'],
        keyHash: 'kh_ab12',
        keyLabel: 'prod',
        tags: ['prod', 'agent'],
        startedAt: '2026-06-01T00:00:00.000Z',
        endedAt: '2026-06-01T00:00:01.200Z',
        responseTimeMs: 1200,
        callCount: 2,
        toolCalls: 1,
        errors: 0,
        ...tokenTotals({
          inputTokens: 100,
          outputTokens: 40,
          nonCachedInputTokens: 80,
          cachedInputTokens: 20,
          totalTokens: 140,
          costUsd: 0.0021,
        }),
      },
      {
        id: 'trc_err',
        traceId: null,
        title: 'errored run',
        status: 'error',
        agentName: null,
        projectId: null,
        projectName: null,
        endpoint: 'messages',
        providers: ['anthropic'],
        keyHash: 'kh_ab12',
        keyLabel: 'prod',
        tags: [],
        startedAt: '2026-06-01T00:01:00.000Z',
        endedAt: null,
        responseTimeMs: null,
        callCount: 1,
        toolCalls: 0,
        errors: 1,
        ...tokenTotals({ inputTokens: 10, totalTokens: 10 }),
      },
    ],
    page: { next: 'eyJ2IjoxLCJzdGFydGVkQXQiOiIyMDI2LTA2LTAxVDAwOjAxOjAwLjAwMFoiLCJpZCI6InRyY19lcnIifQ', hasMore: true, limit: 50 },
    summary: {
      trajectories: 2,
      errorTrajectories: 1,
      spans: 3,
      ...tokenTotals({
        inputTokens: 110,
        outputTokens: 40,
        nonCachedInputTokens: 90,
        cachedInputTokens: 20,
        totalTokens: 150,
        costUsd: 0.0021,
      }),
    },
  };

  // Same errored span rendered under both capture modes: structured SpanError
  // and requestSummary are IDENTICAL; only the text-bearing fields differ.
  const structuredError: SpanError = { httpStatus: 429, code: 'rate_limit_exceeded', type: 'rate_limit_error', retryable: true };
  const spanBase: Omit<SpanDetail, 'captureText' | 'request' | 'response'> = {
    id: 'span_1',
    trajectoryId: 'trc_err',
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    agentName: 'researcher',
    endpoint: 'messages',
    status: 'error',
    keyHash: 'kh_ab12',
    keyLabel: 'prod',
    startedAt: '2026-06-01T00:01:00.000Z',
    endedAt: '2026-06-01T00:01:00.500Z',
    durationMs: 500,
    finishReason: null,
    tags: [],
    requestSummary: { messageCount: 2, hasTools: true, hasImages: false, hasReasoning: false, toolCount: 3 },
    error: structuredError,
    ...tokenTotals({ inputTokens: 10, totalTokens: 10 }),
  };

  const detailCaptureOff: TraceDetail = {
    ...traceList.data[1]!,
    captureText: false,
    // Capture off: no request/response on the span; SpanError has NO message.
    calls: [{ ...spanBase, captureText: false }],
    events: [
      { id: 1, requestId: 'span_1', at: '2026-06-01T00:01:00.100Z', stage: 'error', provider: 'anthropic', model: 'claude-sonnet-4' },
    ],
  };

  const detailCaptureOn: TraceDetail = {
    ...traceList.data[1]!,
    captureText: true,
    calls: [
      {
        ...spanBase,
        captureText: true,
        // Capture on: text-bearing fields present, and the bounded error carries
        // the freeform message in addition to the always-present structured fields.
        request: { messages: [{ role: 'user', content: 'summarize the doc' }] },
        response: { error: { message: 'Rate limit reached for requests' } },
        error: { ...structuredError, message: 'Rate limit reached for requests' },
      },
    ],
    events: [
      { id: 1, requestId: 'span_1', at: '2026-06-01T00:01:00.100Z', stage: 'pre-submit', provider: 'anthropic', model: 'claude-sonnet-4', data: { request: { messages: [{ role: 'user', content: 'summarize the doc' }] } } },
    ],
  };

  // A structured-only-fields case exercising every null + retryable:false.
  const spanErrorNulls: SpanError = { httpStatus: null, code: null, type: null, retryable: null };
  const spanErrorNonRetryable: SpanError = { httpStatus: 400, code: 'invalid_request_error', type: 'invalid_request_error', retryable: false };

  const usageRollups: ReadonlyArray<{ groupBy: UsageRollupResponse['groupBy']; response: UsageRollupResponse }> = (
    ['agent', 'model', 'provider', 'key', 'tag', 'project'] as const
  ).map((groupBy) => ({
    groupBy,
    response: {
      object: 'list',
      groupBy,
      data: [
        { name: groupBy === 'key' ? 'prod' : `${groupBy}-a`, calls: 3, ...tokenTotals({ inputTokens: 90, outputTokens: 30, nonCachedInputTokens: 70, cachedInputTokens: 20, totalTokens: 120, costUsd: 0.0018 }) },
        { name: groupBy === 'key' ? 'kh_ab12' : `${groupBy}-b`, calls: 1, ...tokenTotals({ inputTokens: 10, totalTokens: 10 }) },
      ],
      page: { next: null, hasMore: false, limit: 50 },
      summary: { calls: 4, ...tokenTotals({ inputTokens: 100, outputTokens: 30, nonCachedInputTokens: 80, cachedInputTokens: 20, totalTokens: 130, costUsd: 0.0018 }) },
      window: { since: '2026-06-01T00:00:00.000Z', until: '2026-06-02T00:00:00.000Z' },
    },
  }));

  const retentionOff = { maxAgeSeconds: null, maxBytes: null, maxTraces: null, lastPrunedAt: null };
  const storeStatus: Record<'ok' | 'degraded' | 'disabled', StoreStatus> = {
    ok: {
      object: 'observability_status',
      apiVersion: 'v1',
      state: 'ok',
      enabled: true,
      captureText: false,
      traces: 128,
      spans: 340,
      oldestStartedAt: '2026-05-30T00:00:00.000Z',
      newestStartedAt: '2026-06-01T00:01:00.000Z',
      storageBytes: 262144,
      retention: { maxAgeSeconds: 604800, maxBytes: 67108864, maxTraces: 100000, lastPrunedAt: '2026-06-01T00:00:00.000Z' },
      ingest: { queueDepth: 0, queueCapacity: 1000, droppedEvents: 0, degraded: false, lastErrorAt: null },
    },
    degraded: {
      object: 'observability_status',
      apiVersion: 'v1',
      state: 'degraded',
      enabled: true,
      captureText: true,
      traces: 128,
      spans: 340,
      oldestStartedAt: '2026-05-30T00:00:00.000Z',
      newestStartedAt: '2026-06-01T00:01:00.000Z',
      storageBytes: 262144,
      retention: { maxAgeSeconds: 604800, maxBytes: 67108864, maxTraces: 100000, lastPrunedAt: '2026-06-01T00:00:00.000Z' },
      // Bounded queue shedding to protect the hot path — reported, not silent.
      ingest: { queueDepth: 1000, queueCapacity: 1000, droppedEvents: 57, degraded: true, lastErrorAt: '2026-06-01T00:00:59.000Z' },
    },
    disabled: {
      object: 'observability_status',
      apiVersion: 'v1',
      state: 'disabled',
      enabled: false,
      // Persisted config toggle is ON but the store isn't live this process —
      // the "enabled in config, restart pending" state the one-click UI shows.
      configEnabled: true,
      captureText: false,
      traces: 0,
      spans: 0,
      oldestStartedAt: null,
      newestStartedAt: null,
      storageBytes: null,
      retention: retentionOff,
      ingest: { queueDepth: 0, queueCapacity: 0, droppedEvents: 0, degraded: false, lastErrorAt: null },
    },
  };

  // Bounded-error sanitizer boundary: raw provider value → sanitized field. The
  // `expected` is computed by the shipped canonical `sanitizeErrorField`, so this
  // golden can never disagree with the TS implementation.
  const longValid = 'a'.repeat(ERROR_FIELD_MAX_LENGTH); // exactly 64 chars → valid
  const overlong = 'a'.repeat(ERROR_FIELD_MAX_LENGTH + 1); // 65 chars → null
  const sanitizerInputs: ReadonlyArray<{ name: string; input: unknown }> = [
    { name: 'valid-token', input: 'rate_limit_exceeded' },
    { name: 'valid-token-punctuation', input: 'billing:hard_limit.reached-v2' },
    { name: 'valid-64-chars', input: longValid },
    { name: 'overlong-65-chars', input: overlong },
    { name: 'whitespace-is-freeform', input: 'rate limit exceeded' },
    { name: 'newline-is-freeform', input: 'error\ncode' },
    { name: 'quote-charset-violation', input: 'code"drop' },
    { name: 'empty-string', input: '' },
    { name: 'non-string-number', input: 429 },
    { name: 'non-string-null', input: null },
  ];
  const spanErrorSanitizer = sanitizerInputs.map((c) => ({ name: c.name, input: c.input, expected: sanitizeErrorField(c.input) }));

  // Negative goldens: wire shapes a conformant validator must REJECT.
  const invalid: ReadonlyArray<{ name: string; reason: string; value: unknown }> = [
    { name: 'trace-list-missing-summary', reason: 'summary is required on TraceListResponse', value: { object: 'list', data: [], page: { next: null, hasMore: false, limit: 50 } } },
    { name: 'trace-list-non-list-object', reason: "object must be 'list'", value: { object: 'traces', data: [], page: { next: null, hasMore: false, limit: 50 }, summary: traceList.summary } },
    { name: 'span-error-unsanitized-code', reason: 'code must be a bounded token or null — freeform text is a contract violation', value: { httpStatus: 500, code: 'Internal error: the model returned an unexpected response', type: null, retryable: false } },
    { name: 'span-error-message-without-capture', reason: 'freeform message must be absent when the span captureText is false', value: { span: { captureText: false, error: { httpStatus: 429, code: 'rate_limit_exceeded', type: 'rate_limit_error', retryable: true, message: 'leaked freeform text' } } } },
    { name: 'usage-missing-groupBy', reason: 'groupBy is required on UsageRollupResponse', value: { object: 'list', data: [], page: { next: null, hasMore: false, limit: 50 }, summary: { calls: 0, ...tokenTotals() }, window: { since: null, until: null } } },
    { name: 'store-status-unknown-state', reason: "state must be one of ok|degraded|disabled", value: { ...storeStatus.ok, state: 'broken' } },
  ];

  writeJson(join(VECTORS_DIR, 'observability', 'read-dtos.json'), {
    note:
      'Observability read-API (/observability/v1/*) DTO conformance golden for the DASH0 contract. ' +
      'Each `response` is the exact wire shape a conformant gateway must serialize; ' +
      'capture-off responses omit request/response/message/data entirely (their absence is the ' +
      '"capture off" signal), while the bounded SpanError structured fields and requestSummary are ' +
      'always present. Generated from the TypeScript canonical contract in ' +
      'packages/_test-suite/src/export-conformance.ts (typed against ' +
      'packages/ports/src/observability-dto.ts).',
    apiVersion: 'v1',
    listEnvelope: { object: 'list', pageKeys: ['next', 'hasMore', 'limit'] },
    errorFieldMaxLength: ERROR_FIELD_MAX_LENGTH,
    traceList,
    traceDetailCaptureOff: detailCaptureOff,
    traceDetailCaptureOn: detailCaptureOn,
    spanErrorCases: [
      { name: 'all-fields-structured', error: structuredError },
      { name: 'all-null', error: spanErrorNulls },
      { name: 'non-retryable-4xx', error: spanErrorNonRetryable },
    ],
    spanErrorSanitizer,
    usageRollups,
    storeStatus,
    invalid,
  });
}

function exportGoogleReasoningSignatureVectors(): number {
  const cases = [];
  for (const surface of [
    'reasoning',
    'output-text',
    'output-text-before-call',
  ] as const) {
    for (const policy of ['strict', 'best_effort'] as const) {
      for (const shifted of [false, true]) {
        for (const carrier of ['empty', 'signed', 'absent'] as const) {
          const content = [
            ...(shifted
              ? [
                  {
                    type: 'reasoning_text' as const,
                    text:
                      surface === 'reasoning'
                        ? 'earlier thought'
                        : 'earlier text',
                  },
                ]
              : []),
            {
              type: 'reasoning_text' as const,
              text: surface === 'reasoning' ? 't' : 'a',
              ...(carrier === 'absent'
                ? {}
                : {
                    providerState: [
                      {
                        type: 'google.thought_signature' as const,
                        signature: carrier === 'empty' ? '' : 'c2ln',
                        encoding: 'base64' as const,
                      },
                    ] as const,
                  }),
            },
          ];
          const input: InputItem[] = [
            { type: 'message', role: 'user', content: 'Continue.' },
            ...(shifted
              ? [
                  {
                    type: 'message' as const,
                    role: 'user' as const,
                    content: 'Another question.',
                  },
                ]
              : []),
            ...(surface === 'reasoning'
              ? [
                  {
                    type: 'reasoning' as const,
                    id: 'rs_fixture',
                    assistantMessageId: 'assistant-fixture',
                    content,
                    summary: [],
                  },
                ]
              : [
                  {
                    type: 'message' as const,
                    role: 'assistant' as const,
                    id: 'msg_fixture',
                    assistantMessageId: 'assistant-fixture',
                    content: content.map((part) => ({
                      ...part,
                      type: 'output_text' as const,
                      annotations: [],
                    })),
                  },
                ]),
            ...(surface === 'output-text-before-call'
              ? [
                  {
                    type: 'function_call' as const,
                    id: 'fc_fixture',
                    assistantMessageId: 'assistant-fixture',
                    callId: 'call-fixture',
                    callIdSource: 'router' as const,
                    name: 'lookup',
                    arguments: '{}',
                    providerState: [
                      {
                        type: 'google.thought_signature' as const,
                        signature: 'c2ln',
                        encoding: 'base64' as const,
                      },
                    ] as const,
                  },
                ]
              : []),
          ];
          const request: CanonicalResponseRequest = {
            model: 'fixture-google',
            fidelity: policy,
            input,
          };
          assertCanonicalResponseRequest(request);
          const context = providerEgressContext(
            GEMINI_PROFILE,
            'https://fixture.invalid',
            undefined,
            fidelityDecision(GEMINI_PROFILE, fidelityReport(), policy),
          );
          let expected: unknown;
          try {
            expected = { body: encodeGeminiRequest(request, context) };
          } catch (error) {
            if (!(error instanceof FidelityError)) throw error;
            expected = { error: { name: error.name, issues: error.issues } };
          }
          cases.push({
            name: `${surface === 'reasoning' ? '' : `${surface}/`}${carrier}/${shifted ? 'shifted' : 'first'}/${policy}`,
            request,
            expected,
          });
        }
      }
    }
  }
  writeJson(join(VECTORS_DIR, 'canonical', 'google-reasoning-signature.json'), {
    cases,
  });
  return cases.length;
}

// ── Gateway-dialect tool-call signature vectors ─────────────────────────────
// The GATEWAY-DIALECT lane (distinct from the provider suites above, which pin
// what we send to / read from a real provider API). These pin what our gateway
// puts on the wire for OUR clients, and what it reads back when a client echoes
// it — for all three server dialects.
//
// What is pinned per client dialect, matching the frozen wire contract:
//   1. a SIGNED tool call survives wire→IR→wire (a fixed point);
//   2. an UNSIGNED tool call emits NO signature key at all (byte-identical to
//      the pre-feature wire) — pinned as a FULL match on the wire tool-call
//      object, so an extra key fails;
//   3. an EMPTY-STRING signature is ABSENT in both directions (never emitted,
//      never read back).
//
// Wire homes (frozen — do not change without changing all three ports):
//   openai-chat  tool_call.extra_content.google.thought_signature
//   responses    function_call item .extra_content.google.thought_signature
//   anthropic    tool_use block .signature   (NOT extra_content — it reuses
//                Anthropic's own `thinking.signature` precedent)
//
// Everything below is emitted THROUGH the real codecs (`encodeResponse` /
// `decodeRequest`), so the recorded expectations are authoritative rather than
// hand-computed and cannot drift from the shipped behavior.

const DIALECT_META = { id: 'gwsig_0', model: 'gemini-3-pro', created: 1_700_000_000 };

function dialectResponse(toolCall: DialectIrToolCall): ChatResponse {
  // Not a whole response: the dialect encoders read only these fields.
  return {
    id: DIALECT_META.id,
    provider: 'google',
    model: DIALECT_META.model,
    text: '',
    toolCalls: [toolCall],
    finishReason: 'tool_calls',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  } as unknown as ChatResponse;
}

interface DialectIrToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: unknown;
  readonly signature?: string;
}

// Per-dialect plumbing: emit one wire tool-call object from an IR tool call,
// wrap a wire tool-call object into a full client request, and decode that
// request's tool calls back to IR. Each uses the REAL shipped codec.
interface DialectDriver {
  readonly dialect: string;
  /** Where the signature lives on this client dialect's wire (documentation pin). */
  readonly signatureWirePath: string;
  /** Where the wire tool-call object lives in the encoded response. */
  readonly toolCallWirePath: string;
  /** How a client echoes the wire tool-call object back on the next turn. */
  readonly echoShape: string;
  readonly emit: (call: DialectIrToolCall) => unknown;
  readonly wrap: (toolCallWire: unknown) => unknown;
  readonly decode: (wireRequest: unknown) => ReadonlyArray<DialectIrToolCall>;
}

function decodedToolCalls(messages: ReadonlyArray<Message>): ReadonlyArray<DialectIrToolCall> {
  const out: DialectIrToolCall[] = [];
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

const DIALECT_DRIVERS: ReadonlyArray<DialectDriver> = [
  {
    dialect: 'openai-chat',
    signatureWirePath: 'tool_call.extra_content.google.thought_signature',
    toolCallWirePath: 'choices[0].message.tool_calls[0]',
    echoShape: 'messages[] entry { role: "assistant", content: null, tool_calls: [<toolCallWire>] }',
    emit: (call) => encodeOpenAiChatResponse(dialectResponse(call), DIALECT_META).choices[0]?.message.tool_calls?.[0],
    wrap: (toolCallWire) => ({
      model: DIALECT_META.model,
      messages: [{ role: 'assistant', content: null, tool_calls: [toolCallWire] }],
    }),
    decode: (wireRequest) => decodedToolCalls(decodeOpenAiChatRequest(wireRequest).request.messages),
  },
  {
    dialect: 'responses',
    signatureWirePath: 'function_call.extra_content.google.thought_signature',
    toolCallWirePath: 'output[<type="function_call">]',
    echoShape: 'input[] entry: the function_call item, replayed verbatim',
    emit: (call) =>
      encodeResponsesResponse(dialectResponse(call), DIALECT_META).output.find((i) => i.type === 'function_call'),
    wrap: (toolCallWire) => ({ model: DIALECT_META.model, input: [toolCallWire] }),
    decode: (wireRequest) => decodedToolCalls(decodeResponsesRequest(wireRequest).request.messages),
  },
  {
    dialect: 'anthropic',
    signatureWirePath: 'tool_use.signature',
    toolCallWirePath: 'content[<type="tool_use">]',
    echoShape: 'messages[] entry { role: "assistant", content: [<toolCallWire>] }',
    emit: (call) => encodeAnthropicResponse(dialectResponse(call), DIALECT_META).content[0],
    wrap: (toolCallWire) => ({
      model: DIALECT_META.model,
      messages: [{ role: 'assistant', content: [toolCallWire] }],
    }),
    decode: (wireRequest) => decodedToolCalls(decodeAnthropicRequest(wireRequest).request.messages),
  },
];

const DIALECT_SIGNATURE = 'c2lnLTEyMw==';

// The wire tool-call object a client sends when it carries an EXPLICIT empty
// signature. Built per client dialect from the unsigned emitted object + the dialect's
// own empty-valued signature carrier (the only case that cannot be generated by
// the encoder — by design, the encoder never emits one).
function withEmptySignature(dialect: string, unsignedWire: unknown): unknown {
  const base = unsignedWire as Record<string, unknown>;
  if (dialect === 'anthropic') return { ...base, signature: '' };
  return { ...base, extra_content: { google: { thought_signature: '' } } };
}

function exportGatewayDialectVectors(): number {
  const irSigned: DialectIrToolCall = {
    id: 'call_0',
    name: 'get_weather',
    arguments: { city: 'Tokyo' },
    signature: DIALECT_SIGNATURE,
  };
  const irUnsigned: DialectIrToolCall = { id: 'call_0', name: 'get_weather', arguments: { city: 'Tokyo' } };
  const irEmpty: DialectIrToolCall = { ...irUnsigned, signature: '' };

  let caseCount = 0;
  const dialects = DIALECT_DRIVERS.map((d) => {
    const signedWire = d.emit(irSigned);
    const unsignedWire = d.emit(irUnsigned);
    const emptyEgressWire = d.emit(irEmpty);
    const emptyIngressWire = withEmptySignature(d.dialect, unsignedWire);

    const mkCase = (
      name: string,
      description: string,
      response: ChatResponse,
      expectedToolCallWire: unknown,
      ingressToolCallWire: unknown
    ): unknown => {
      const wireRequest = d.wrap(ingressToolCallWire);
      caseCount += 1;
      return {
        name,
        description,
        egress: {
          // Canonical IR handed to `encodeResponse` with the shared `meta`.
          response: toJson(response),
          // FULL match (not a subset) of the emitted wire tool-call object at
          // `toolCallWirePath` — an extra or missing key is a failure. This is
          // what makes the unsigned/empty cases a byte-identical-wire pin.
          expectedToolCallWire: toJson(expectedToolCallWire),
        },
        ingress: {
          // A complete client request for this dialect carrying the wire
          // tool-call object, ready to feed to `decodeRequest` as-is.
          wireRequest: toJson(wireRequest),
          // The IR tool calls `decodeRequest` must produce (projection:
          // id, name, arguments, and `signature` ONLY when present).
          expectedToolCalls: toJson(d.decode(wireRequest)),
        },
      };
    };

    const cases = [
      mkCase(
        'signed_survives_wire_to_ir_to_wire',
        'A signed tool call emits the dialect signature key on egress; echoing that exact wire object back on the next turn restores `ToolCall.signature` verbatim — a fixed point.',
        dialectResponse(irSigned),
        signedWire,
        signedWire
      ),
      mkCase(
        'unsigned_emits_no_signature_key',
        'An unsigned tool call emits NO signature key anywhere on the wire object — byte-identical to the wire before per-call signatures existed. Ingress of that object yields an IR tool call with no `signature`.',
        dialectResponse(irUnsigned),
        unsignedWire,
        unsignedWire
      ),
      mkCase(
        'empty_signature_is_absent_in_both_directions',
        'An empty-string `ToolCall.signature` is ABSENT: egress emits the same key-less wire object as the unsigned case, and an ingress wire object carrying an explicit empty signature decodes to an IR tool call with no `signature`.',
        dialectResponse(irEmpty),
        emptyEgressWire,
        emptyIngressWire
      ),
    ];

    return {
      dialect: d.dialect,
      signatureWirePath: d.signatureWirePath,
      toolCallWirePath: d.toolCallWirePath,
      echoShape: d.echoShape,
      cases,
    };
  });

  writeJson(join(VECTORS_DIR, 'gateway-dialects', 'tool-call-signature.json'), {
    note:
      'Gateway-dialect tool-call signature vectors. Pins, per SERVER dialect, ' +
      'that (1) a signed tool call survives wire→IR→wire, (2) an unsigned one ' +
      'emits a byte-identical no-key wire, and (3) an empty-string signature is ' +
      'absent in both directions. Emitted through the real TS codecs. Language-' +
      'neutral: `egress.response` is canonical IR, `ingress.wireRequest` is a ' +
      'complete dialect request body. See conformance/VECTORS.md.',
    suite: 'gateway-dialects',
    name: 'tool-call-signature',
    // `meta` is the gateway-minted egress envelope each port passes to its
    // `encodeResponse` — the recorded wire objects assume exactly these values.
    meta: DIALECT_META,
    // The opaque signature value used by every signed case (verbatim base64,
    // never decoded).
    signature: DIALECT_SIGNATURE,
    dialects,
  });
  writeJson(join(VECTORS_DIR, 'gateway-dialects', 'index.json'), {
    suite: 'gateway-dialects',
    files: ['tool-call-signature.json'],
  });
  return caseCount;
}

// ── OpenAI Chat content-part vectors ──────────────────────────────
// Wire↔IR pins for the OpenAI Chat multimodal user-content parts beyond text
// and image_url: `file` video data URLs and `input_audio`. The case set below
// is the source of truth for the WIRE parts; the canonical parts and error
// strings are RECORDED through the real openai-chat codec (the gateway-dialects
// pattern), so the emitted expectations cannot drift from shipped TS behavior.

const CONTENT_PART_SUCCESS_CASES: ReadonlyArray<{ name: string; wirePart: unknown }> = [
  { name: 'file_video_mp4', wirePart: { type: 'file', file: { file_data: 'data:video/mp4;base64,AAEC' } } },
  { name: 'input_audio_wav', wirePart: { type: 'input_audio', input_audio: { data: 'SGk=', format: 'wav' } } },
  { name: 'input_audio_mp3', wirePart: { type: 'input_audio', input_audio: { data: 'SGk=', format: 'mp3' } } },
];

const CONTENT_PART_ERROR_CASES: ReadonlyArray<{ name: string; role?: 'tool'; wirePart: unknown }> = [
  {
    name: 'tool_file_video',
    role: 'tool',
    wirePart: { type: 'file', file: { file_data: 'data:video/mp4;base64,AAEC' } },
  },
  {
    name: 'tool_input_audio',
    role: 'tool',
    wirePart: { type: 'input_audio', input_audio: { data: 'SGk=', format: 'wav' } },
  },
];

function exportOpenAiChatContentPartVectors(): { success: number; error: number } {
  const successCases = CONTENT_PART_SUCCESS_CASES.map(({ name, wirePart }) => {
    const decoded = decodeOpenAiChatRequest({ model: 'm', messages: [{ role: 'user', content: [wirePart] }] });
    const message = decoded.request.messages[0];
    if (message?.role !== 'user' || !Array.isArray(message.content)) {
      throw new Error(`content-part vector ${name}: expected a user message with content parts`);
    }
    return { name, wirePart, canonicalPart: toJson(message.content[0]) };
  });

  const errorCases = CONTENT_PART_ERROR_CASES.map(({ name, role, wirePart }) => {
    const wireMessage =
      role === 'tool'
        ? { role: 'tool', tool_call_id: 'call_1', content: [wirePart] }
        : { role: 'user', content: [wirePart] };
    try {
      decodeOpenAiChatRequest({ model: 'm', messages: [wireMessage] });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return role === 'tool'
        ? { name, role, wirePart, error: error.message }
        : { name, wirePart, error: error.message };
    }
    throw new Error(`content-part vector ${name}: decode unexpectedly succeeded`);
  });

  writeJson(join(VECTORS_DIR, 'openai-chat', 'content-parts.json'), {
    note:
      'OpenAI Chat multimodal content-part vectors: `file` video data ' +
      'URLs and `input_audio` wire parts → canonical video/audio parts, plus the ' +
      'pinned tool-content rejections. canonicalPart and error strings are ' +
      'recorded through the real TS codec and asserted byte-exactly by every ' +
      'language. See conformance/VECTORS.md.',
    dialect: 'openai-chat',
    suite: 'content-parts',
    successCases,
    errorCases,
  });
  return { success: successCases.length, error: errorCases.length };
}

// ── Control-event contract ──────────────────────────────────────────────────
// Emits the language-neutral JSON Schema (conformance/schemas/ts-compiled/control-events/)
// and golden valid/invalid vectors (conformance/vectors/ts-compiled/control-events/). The
// schema's enums are BUILT from the shipped const arrays, so schema ⇄ TS can
// never drift; every valid golden is typed `ControlEvent`, so a golden that
// violates the contract fails to compile.

function buildControlEventSchema(): unknown {
  const str = { type: 'string' } as const;
  const nullableStr = { type: ['string', 'null'] } as const;
  const enumOf = (values: readonly string[]) => ({ type: 'string', enum: [...values] });
  const strictObject = (properties: Record<string, unknown>, required: readonly string[]) => ({
    type: 'object',
    additionalProperties: false,
    properties,
    required: [...required],
  });

  const changedFields = { type: 'array', items: enumOf(CONTROL_CHANGED_FIELDS) };
  const patterned = (pattern: RegExp) => ({ type: 'string', pattern: pattern.source });
  const whenEventType = (eventType: string, then: Record<string, unknown>) => ({
    if: { properties: { eventType: { const: eventType } }, required: ['eventType'] },
    then,
  });
  const whenActorKind = (kinds: readonly string[], id: unknown) => ({
    if: { properties: { kind: { enum: [...kinds] } }, required: ['kind'] },
    then: { properties: { id } },
  });
  const authSucceededData = strictObject({ method: enumOf(CONTROL_AUTH_SUCCEEDED_METHODS), providerId: str }, ['method']);
  const sessionRevokedData = strictObject({ reasonCode: enumOf(CONTROL_SESSION_REVOKED_REASONS) }, ['reasonCode']);
  const stagedChange = { required: ['resource'], properties: { resource: { properties: { type: { const: 'staged_change' }, id: patterned(CONTROL_STAGED_CHANGE_ID_PATTERN) } } } };
  const approvalRequestedData = strictObject({
    stagedId: patterned(CONTROL_STAGED_CHANGE_ID_PATTERN),
    operation: enumOf(CONTROL_APPROVAL_OPERATIONS),
    workspaceIds: { type: 'array', minItems: 1, items: patterned(CONTROL_WORKSPACE_ID_PATTERN) },
    editCount: { type: 'integer', minimum: 1 },
    keyId: patterned(CONTROL_KEY_ID_PATTERN),
  }, ['stagedId', 'operation', 'workspaceIds', 'editCount', 'keyId']);
  const approvalResolvedData = strictObject({
    stagedId: patterned(CONTROL_STAGED_CHANGE_ID_PATTERN),
    operation: enumOf(CONTROL_APPROVAL_OPERATIONS),
    outcome: enumOf(CONTROL_APPROVAL_OUTCOMES),
    keyId: patterned(CONTROL_KEY_ID_PATTERN),
  }, ['stagedId', 'operation', 'outcome', 'keyId']);
  // A change that applies a staged change: its id, its token, and every binding edit.
  const stagedRole = enumOf(['admin', 'developer', 'viewer']);
  const stagedBudget = strictObject({ window: enumOf(['day', 'week', 'month']), limitNanoUsd: { type: 'integer', minimum: 1 } }, ['window', 'limitNanoUsd']);
  const stagedData = strictObject({
    id: patterned(CONTROL_STAGED_CHANGE_ID_PATTERN),
    by: strictObject({ keyId: patterned(CONTROL_KEY_ID_PATTERN) }, ['keyId']),
    workspaceIds: { type: 'array', minItems: 1, items: patterned(CONTROL_WORKSPACE_ID_PATTERN) },
    edits: {
      type: 'array',
      minItems: 1,
      items: {
        ...strictObject({
          workspaceId: patterned(CONTROL_WORKSPACE_ID_PATTERN), change: enumOf(CONTROL_STAGED_EDIT_KINDS), providerId: patterned(CONTROL_PROVIDER_ID_PATTERN),
          group: { type: 'string', minLength: 1 }, role: stagedRole, budget: stagedBudget, before: strictObject({ role: stagedRole, budget: stagedBudget }, ['role']),
        }, ['workspaceId', 'change', 'providerId', 'group', 'role']),
        if: { properties: { change: { const: 'changed' } }, required: ['change'] },
        then: { required: ['before'] },
        else: { not: { required: ['before'] } },
      },
    },
  }, ['id', 'by', 'workspaceIds', 'edits']);

  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://tokedex.dev/schemas/ts-compiled/control-events/control-event.schema.json',
    title: 'ControlEvent',
    description:
      'OBS0 control-plane event envelope. Strict allowlist at every level: producers cannot ' +
      'attach a request body, argv, headers, prompt/response, config diff, exception, or attributes bag. ' +
      'TypeScript compiled host contract. Rust and Python retain the frozen legacy schema.',
    type: 'object',
    additionalProperties: false,
    required: [
      'schemaVersion', 'eventType', 'eventVersion', 'eventId', 'journalId', 'sequence',
      'occurredAt', 'recordedAt', 'category', 'severity', 'source', 'node', 'scope', 'actor', 'correlation', 'data',
    ],
    // The security events' data is pinned by event type. A revoked session's
    // `{reasonCode}` is also a valid operational body, so it cannot be told
    // apart inside the untagged `data.oneOf`; it names its session as resource.
    allOf: [
      whenEventType('control.auth.succeeded', { properties: { data: authSucceededData } }),
      whenEventType('control.session.revoked', {
        required: ['resource'],
        properties: {
          data: sessionRevokedData,
          resource: { properties: { type: { const: 'session' }, id: patterned(CONTROL_SESSION_ID_PATTERN) } },
        },
      }),
      whenEventType('control.approval.requested', { ...stagedChange, properties: { ...stagedChange.properties, data: approvalRequestedData } }),
      whenEventType('control.approval.resolved', { ...stagedChange, properties: { ...stagedChange.properties, data: approvalResolvedData } }),
      { if: { properties: { data: { required: ['staged'] } }, required: ['data'] }, then: stagedChange },
    ],
    properties: {
      schemaVersion: { const: 1 },
      eventType: enumOf(CONTROL_EVENT_TYPES),
      eventVersion: { type: 'integer', minimum: 1 },
      eventId: str,
      journalId: str,
      sequence: { type: 'integer', minimum: 0 },
      occurredAt: { type: 'string', format: 'date-time' },
      recordedAt: { type: 'string', format: 'date-time' },
      category: enumOf(CONTROL_EVENT_CATEGORIES),
      severity: enumOf(CONTROL_EVENT_SEVERITIES),
      source: enumOf(CONTROL_EVENT_SOURCES),
      node: strictObject(
        { nodeId: str, replicaId: str, cellId: nullableStr, region: nullableStr },
        ['nodeId', 'replicaId', 'cellId', 'region']
      ),
      scope: strictObject({ tenantId: nullableStr, workspaceId: nullableStr }, ['tenantId', 'workspaceId']),
      // Each kind's id shape: a management key's bare key id and a user's `usr_`
      // id are public and recorded verbatim; the master key and an operator are
      // a fingerprint or null. A session actor names its `ses_` credential.
      actor: {
        ...strictObject(
          { kind: enumOf(CONTROL_ACTOR_KINDS), id: nullableStr, authMethod: enumOf(CONTROL_AUTH_METHODS), credentialId: patterned(CONTROL_CREDENTIAL_ID_PATTERN) },
          ['kind', 'id', 'authMethod']
        ),
        allOf: [
          whenActorKind(['management_key'], patterned(CONTROL_KEY_ID_PATTERN)),
          whenActorKind(['user'], patterned(CONTROL_USER_ID_PATTERN)),
          whenActorKind(['master_key', 'operator'], { anyOf: [{ type: 'null' }, patterned(CONTROL_FINGERPRINT_ID_PATTERN)] }),
          {
            if: { properties: { kind: { enum: ['operator', 'system'] } }, required: ['kind'] },
            then: { not: { required: ['credentialId'] } },
          },
          {
            // A bare key id names a user's personal token, which is a bearer.
            if: { properties: { credentialId: patterned(CONTROL_KEY_ID_PATTERN) }, required: ['credentialId'] },
            then: { properties: { kind: { const: 'user' }, authMethod: { const: 'bearer' } } },
          },
          {
            if: { properties: { authMethod: { const: 'session' } }, required: ['authMethod'] },
            then: { required: ['credentialId'], properties: { credentialId: patterned(CONTROL_SESSION_ID_PATTERN) } },
            else: { not: { required: ['credentialId'], properties: { credentialId: patterned(CONTROL_SESSION_ID_PATTERN) } } },
          },
        ],
      },
      correlation: strictObject(
        { operationId: str, requestId: str, correlationId: str, causationEventId: str },
        ['operationId']
      ),
      resource: strictObject({ type: enumOf(CONTROL_RESOURCE_TYPES), id: str }, ['type', 'id']),
      revisions: strictObject({ before: str, candidate: str, active: str, durable: str }, []),
      data: {
        description: 'Strict per-variant allowlist. No forbidden secret/text keys: ' + FORBIDDEN_DATA_KEYS.join(', '),
        oneOf: [
          strictObject({ action: enumOf(CONTROL_AUDIT_ACTIONS), changedFields, idempotencyKeyHash: str, previousPlanDigest: patterned(/^sha256:[0-9a-f]{64}$/u), staged: stagedData }, ['action']),
          strictObject({ action: enumOf(CONTROL_AUDIT_ACTIONS), outcome: enumOf(CONTROL_TERMINAL_OUTCOMES), changedFields, reasonCode: str, staged: stagedData }, ['action', 'outcome']),
          strictObject({ action: enumOf(CONTROL_AUDIT_ACTIONS), priorEventId: str, resolution: enumOf(CONTROL_RECONCILE_RESOLUTIONS), observedDurableRevision: str }, ['action', 'priorEventId', 'resolution']),
          strictObject({ routeTemplate: patterned(CONTROL_ROUTE_TEMPLATE_PATTERN), reasonCode: patterned(CONTROL_REASON_CODE_PATTERN), count: { type: 'integer' }, firstAt: str, lastAt: str }, ['routeTemplate', 'reasonCode']),
          strictObject({ resourceType: enumOf(CONTROL_RESOURCE_TYPES), outcome: enumOf(['succeeded', 'rejected']) }, ['resourceType', 'outcome']),
          approvalRequestedData,
          approvalResolvedData,
          authSucceededData,
          // Operational data — bounded allowlist covering every operational type.
          strictObject({
            stage: enumOf(['prepare', 'persist', 'activate']), reasonCode: str, durationMs: { type: 'number' },
            revision: str, build: str, mode: enumOf(['local-required', 'local-best-effort', 'off']), generation: { type: 'integer' },
            fromSequence: { type: 'integer' }, toSequence: { type: 'integer' }, byteCount: { type: 'integer' },
            droppedCount: { type: 'integer' }, truncatedBytes: { type: 'integer' }, incompleteIntents: { type: 'integer' },
            count: { type: 'integer' }, firstAt: str, lastAt: str, exporterId: str, origin: str,
            queueDepth: { type: 'integer' }, lagSeconds: { type: 'number' }, projectionId: str, projectionVersion: str, checksum: str,
          }, []),
        ],
      },
    },
  };
}

function exportControlEventGolden(): void {
  writeJson(join(SCHEMAS_DIR, 'ts-compiled', 'control-events', 'control-event.schema.json'), buildControlEventSchema());

  const node = CONFORMANCE_NODE;
  const scope = { tenantId: null, workspaceId: null };
  // A master-key actor id is an HMAC fingerprint: 64 lowercase hex characters.
  const masterActor = { kind: 'master_key', id: conformanceFingerprint('principal_hmac_conformance'), authMethod: 'bearer' } as const;
  const systemActor = { kind: 'system', id: null, authMethod: 'none' } as const;

  // Valid goldens — each typed `ControlEvent` (compile-time contract check).
  const valid: ReadonlyArray<{ name: string; event: ControlEvent }> = [
    {
      name: 'change-completed-committed-provider-disable',
      event: {
        schemaVersion: 1, eventType: 'control.change.completed', eventVersion: 1,
        eventId: '3cec5664-1b7b-4dc0-a420-d94a8228e83b', journalId: 'jnl_conformance', sequence: 184,
        occurredAt: '2026-07-16T12:34:56.789Z', recordedAt: '2026-07-16T12:34:56.792Z',
        category: 'audit', severity: 'info', source: 'control_http', node, scope, actor: masterActor,
        correlation: { operationId: '2b7cf99e-e09d-4fca-aa6a-b66211bfb2df', requestId: 'req_1' },
        resource: { type: 'provider_deployment', id: 'deployment_conformance' },
        revisions: { before: 'cfg_sha256_before', candidate: 'cfg_sha256_after', active: 'cfg_sha256_after', durable: 'cfg_sha256_after' },
        data: { action: 'provider.disable', outcome: 'committed', changedFields: ['enabled'] },
      },
    },
    {
      name: 'change-requested-provider-create',
      event: {
        schemaVersion: 1, eventType: 'control.change.requested', eventVersion: 1,
        eventId: 'a1111111-1111-4111-8111-111111111111', journalId: 'jnl_conformance', sequence: 185,
        occurredAt: '2026-07-16T12:35:00.000Z', recordedAt: '2026-07-16T12:35:00.001Z',
        category: 'audit', severity: 'info', source: 'control_http', node, scope, actor: masterActor,
        correlation: { operationId: 'op_create_1', requestId: 'req_2' },
        resource: { type: 'provider_deployment', id: 'deployment_new' },
        revisions: { before: 'cfg_sha256_before' },
        data: { action: 'provider.create' },
      },
    },
    {
      name: 'change-completed-rejected-invalid-input',
      event: {
        schemaVersion: 1, eventType: 'control.change.completed', eventVersion: 1,
        eventId: 'a2222222-2222-4222-8222-222222222222', journalId: 'jnl_conformance', sequence: 186,
        occurredAt: '2026-07-16T12:36:00.000Z', recordedAt: '2026-07-16T12:36:00.001Z',
        category: 'audit', severity: 'warning', source: 'control_http', node, scope, actor: masterActor,
        correlation: { operationId: 'op_bad_1', requestId: 'req_3' },
        data: { action: 'provider.create', outcome: 'rejected', reasonCode: 'invalid_model_list_entry' },
      },
    },
    {
      name: 'change-completed-partial-apply-persist-hazard',
      event: {
        schemaVersion: 1, eventType: 'control.change.completed', eventVersion: 1,
        eventId: 'a3333333-3333-4333-8333-333333333333', journalId: 'jnl_conformance', sequence: 187,
        occurredAt: '2026-07-16T12:37:00.000Z', recordedAt: '2026-07-16T12:37:00.001Z',
        category: 'audit', severity: 'error', source: 'control_http', node, scope, actor: masterActor,
        correlation: { operationId: 'op_partial_1' },
        resource: { type: 'provider_deployment', id: 'deployment_conformance' },
        revisions: { before: 'cfg_sha256_before', candidate: 'cfg_sha256_after', active: 'cfg_sha256_after', durable: 'cfg_sha256_before' },
        data: { action: 'provider.enable', outcome: 'partial', changedFields: ['enabled'], reasonCode: 'persist_failed_after_activate' },
      },
    },
    {
      name: 'change-completed-failed-write-conflict',
      event: {
        schemaVersion: 1, eventType: 'control.change.completed', eventVersion: 1,
        eventId: 'a3344444-4444-4444-8444-444444444444', journalId: 'jnl_conformance', sequence: 187,
        occurredAt: '2026-07-16T12:38:00.000Z', recordedAt: '2026-07-16T12:38:00.001Z',
        category: 'audit', severity: 'error', source: 'control_http', node, scope, actor: masterActor,
        correlation: { operationId: 'op_conflict_1' },
        resource: { type: 'credential_binding', id: 'ANTHROPIC_API_KEY' },
        revisions: {
          before: 'store-state.v2:7:11111111-1111-4111-8111-111111111111',
          candidate: 'store-state.v2:8:22222222-2222-4222-8222-222222222222',
          durable: 'store-state.v2:8:33333333-3333-4333-8333-333333333333',
        },
        data: { action: 'credential.set', outcome: 'failed', reasonCode: 'write_conflict' },
      },
    },
    {
      name: 'change-reconciled-startup',
      event: {
        schemaVersion: 1, eventType: 'control.change.reconciled', eventVersion: 1,
        eventId: 'a4444444-4444-4444-8444-444444444444', journalId: 'jnl_conformance', sequence: 188,
        occurredAt: '2026-07-16T12:40:00.000Z', recordedAt: '2026-07-16T12:40:00.001Z',
        category: 'audit', severity: 'warning', source: 'reconciler', node, scope, actor: systemActor,
        correlation: { operationId: 'op_partial_1', causationEventId: 'a3333333-3333-4333-8333-333333333333' },
        resource: { type: 'provider_deployment', id: 'deployment_conformance' },
        data: { action: 'provider.enable', priorEventId: 'a3333333-3333-4333-8333-333333333333', resolution: 'not_committed', observedDurableRevision: 'cfg_sha256_before' },
      },
    },
    {
      name: 'auth-denied-coalesced',
      event: {
        schemaVersion: 1, eventType: 'control.auth.denied', eventVersion: 1,
        eventId: 'a5555555-5555-4555-8555-555555555555', journalId: 'jnl_conformance', sequence: 189,
        occurredAt: '2026-07-16T12:41:00.000Z', recordedAt: '2026-07-16T12:41:00.001Z',
        category: 'audit', severity: 'warning', source: 'control_http', node, scope,
        actor: { kind: 'master_key', id: conformanceFingerprint('principal_hmac_unknown'), authMethod: 'bearer' },
        correlation: { operationId: 'op_denied_1' },
        data: { routeTemplate: '/control/providers/:name', reasonCode: 'invalid_master_key', count: 12, firstAt: '2026-07-16T12:40:00.000Z', lastAt: '2026-07-16T12:41:00.000Z' },
      },
    },
    {
      name: 'read-sensitive-keys',
      event: {
        schemaVersion: 1, eventType: 'control.read.sensitive', eventVersion: 1,
        eventId: 'a6666666-6666-4666-8666-666666666666', journalId: 'jnl_conformance', sequence: 190,
        occurredAt: '2026-07-16T12:42:00.000Z', recordedAt: '2026-07-16T12:42:00.001Z',
        category: 'audit', severity: 'info', source: 'control_http', node, scope, actor: masterActor,
        correlation: { operationId: 'op_read_1', requestId: 'req_4' },
        data: { resourceType: 'credential_binding', outcome: 'succeeded' },
      },
    },
    {
      name: 'change-completed-committed-observability-enable',
      event: {
        schemaVersion: 1, eventType: 'control.change.completed', eventVersion: 1,
        eventId: 'c1111111-1111-4111-8111-111111111111', journalId: 'jnl_conformance', sequence: 193,
        occurredAt: '2026-07-18T09:00:00.000Z', recordedAt: '2026-07-18T09:00:00.002Z',
        category: 'audit', severity: 'info', source: 'control_http', node, scope, actor: masterActor,
        correlation: { operationId: 'op_obs_enable_1', requestId: 'req_obs_1' },
        resource: { type: 'server_settings', id: 'server.observability' },
        revisions: { before: 'cfg_sha256_before', candidate: 'cfg_sha256_after', active: 'cfg_sha256_after', durable: 'cfg_sha256_after' },
        data: { action: 'observability.enable', outcome: 'committed', changedFields: ['observabilityEnabled'] },
      },
    },
    {
      name: 'change-requested-observability-disable',
      event: {
        schemaVersion: 1, eventType: 'control.change.requested', eventVersion: 1,
        eventId: 'c2222222-2222-4222-8222-222222222222', journalId: 'jnl_conformance', sequence: 194,
        occurredAt: '2026-07-18T09:05:00.000Z', recordedAt: '2026-07-18T09:05:00.001Z',
        category: 'audit', severity: 'info', source: 'control_http', node, scope, actor: masterActor,
        correlation: { operationId: 'op_obs_disable_1', requestId: 'req_obs_2' },
        resource: { type: 'server_settings', id: 'server.observability' },
        revisions: { before: 'cfg_sha256_after' },
        data: { action: 'observability.disable', changedFields: ['observabilityEnabled'] },
      },
    },
    // `master-key rotate`. Two properties this golden exists to pin
    // cross-language, neither of which follows from the enum:
    //
    //   1. THE REVISIONS COINCIDE. `revisionInput` elides `masterKeyVerifier`
    //      from the config digest in all three ports (it is credential-derived
    //      material and the digest rides audit events), so `before` and
    //      `candidate` are the SAME hash on every rotate. `changedFields` is
    //      consequently the only in-event evidence anything changed. A port that
    //      "fixes" the coincidence by hashing the verifier breaks this golden —
    //      which is the point.
    //   2. THE RESOURCE ID IS A CONFIG PATH, not a fingerprint. Neither the old
    //      key, the new key, nor either verifier may ride the event in any form,
    //      including as a stable id.
    //
    // `source: control_cli` + an operator actor with `authMethod: none`: rotate
    // is offline and local-possession-authorized — there is no bearer to
    // fingerprint, because the key being replaced is the bearer.
    {
      name: 'change-completed-committed-master-key-rotate',
      event: {
        schemaVersion: 1, eventType: 'control.change.completed', eventVersion: 1,
        eventId: 'd1111111-1111-4111-8111-111111111111', journalId: 'jnl_conformance', sequence: 195,
        occurredAt: '2026-08-05T10:00:00.000Z', recordedAt: '2026-08-05T10:00:00.002Z',
        category: 'audit', severity: 'info', source: 'control_cli', node, scope,
        actor: { kind: 'operator', id: null, authMethod: 'none' },
        correlation: { operationId: 'op_master_key_rotate_1' },
        resource: { type: 'master_key', id: 'server.masterKeyVerifier' },
        // Deliberately EQUAL — see (1) above.
        revisions: { before: 'cfg_sha256_rotate', candidate: 'cfg_sha256_rotate', active: 'cfg_sha256_rotate', durable: 'cfg_sha256_rotate' },
        data: { action: 'master_key.rotate', outcome: 'committed', changedFields: ['masterKeyVerifier'] },
      },
    },
    {
      name: 'operational-persist-succeeded',
      event: {
        schemaVersion: 1, eventType: 'control.persist.succeeded', eventVersion: 1,
        eventId: 'b1111111-1111-4111-8111-111111111111', journalId: 'jnl_conformance', sequence: 191,
        occurredAt: '2026-07-16T12:34:56.700Z', recordedAt: '2026-07-16T12:34:56.701Z',
        category: 'operational', severity: 'info', source: 'runtime', node, scope, actor: systemActor,
        correlation: { operationId: '2b7cf99e-e09d-4fca-aa6a-b66211bfb2df' },
        data: { stage: 'persist', durationMs: 3, revision: 'cfg_sha256_after' },
      },
    },
    {
      name: 'operational-journal-rotated',
      event: {
        schemaVersion: 1, eventType: 'control.journal.rotated', eventVersion: 1,
        eventId: 'b2222222-2222-4222-8222-222222222222', journalId: 'jnl_conformance', sequence: 192,
        occurredAt: '2026-07-17T00:00:00.000Z', recordedAt: '2026-07-17T00:00:00.001Z',
        category: 'operational', severity: 'info', source: 'journal', node, scope, actor: systemActor,
        correlation: { operationId: 'op_rotate_1' },
        data: { generation: 2, fromSequence: 1, toSequence: 192, byteCount: 16777216 },
      },
    },
    ...(['catalogue.release.apply', 'catalogue.release.rollback'] as const).map((action, index): { name: string; event: ControlEvent } => ({
      name: `change-completed-committed-${action}`,
      event: {
        schemaVersion: 1, eventType: 'control.change.completed', eventVersion: 1,
        eventId: `c0000000-0000-4000-8000-00000000000${index}`, journalId: 'jnl_conformance', sequence: 200 + index,
        occurredAt: '2026-07-16T12:34:56.789Z', recordedAt: '2026-07-16T12:34:56.792Z',
        category: 'audit', severity: 'info', source: 'control_cli', node, scope,
        actor: { kind: 'operator', id: null, authMethod: 'none' },
        correlation: { operationId: `op_catalogue_${index}` },
        resource: { type: 'config', id: 'compiled-catalogue' },
        revisions: {
          before: `store-state.v2:${index + 1}:11111111-1111-4111-8111-111111111111`,
          candidate: `store-state.v2:${index + 2}:22222222-2222-4222-8222-222222222222`,
        },
        data: { action, outcome: 'committed', changedFields: ['compiledAuthoring', 'virtualKeys'] },
      },
    })),
  ];

  // Invalid goldens — a conformant validator MUST reject each.
  const invalid: ReadonlyArray<{ name: string; reason: string; event: unknown }> = [
    {
      name: 'forbidden-data-key-headers',
      reason: 'data carries a forbidden key (headers) — strict allowlist violation',
      event: { ...valid[0]!.event, data: { action: 'provider.disable', outcome: 'committed', headers: { authorization: 'Bearer sk-leak' } } },
    },
    {
      name: 'unknown-top-level-body',
      reason: 'unknown top-level envelope key (body)',
      event: { ...valid[0]!.event, body: { prompt: 'do-not-leak' } },
    },
    {
      name: 'completed-without-outcome',
      reason: 'control.change.completed requires a terminal outcome',
      event: { ...valid[0]!.event, data: { action: 'provider.disable', changedFields: ['enabled'] } },
    },
    {
      name: 'unknown-action',
      reason: 'action not in the exact audit-action enum',
      event: { ...valid[0]!.event, data: { action: 'provider.nuke', outcome: 'committed' } },
    },
    {
      name: 'category-plane-mismatch',
      reason: 'audit eventType carried with category operational',
      event: { ...valid[0]!.event, category: 'operational' },
    },
    {
      name: 'bad-severity',
      reason: 'severity not in enum',
      event: { ...valid[0]!.event, severity: 'fatal' },
    },
  ];

  // GET /control/v1/status golden — the banner-driving states.
  const emptyExporters: ControlStatus['exporters'] = [];
  const owned: ControlStatus['writer'] = {
    owned: true, conflict: false, ownerNodeId: 'node_conformance', ownerReplicaId: 'replica_conformance', ownerLanguage: 'typescript', lastHeartbeatAt: '2026-07-18T00:00:00.000Z',
  };
  const fullJournal: ControlStatus['journal'] = { journalId: 'jnl_conformance', generation: 2, retainedFromSequence: 1, retainedToSequence: 192, segments: 3, bytes: 1048576, oldestEventAgeSeconds: 86400 };
  const status: Record<'local_required_ok' | 'degraded' | 'off' | 'writer_conflict', ControlStatus> = {
    local_required_ok: {
      object: 'control_status', apiVersion: 1, mode: 'local-required', local: 'on', mutationReady: true, unsafeOverride: false,
      writer: owned, journal: fullJournal,
      queues: { auditQueueDepth: 0, auditQueueCapacity: 1024, operationalQueueDepth: 0, operationalQueueCapacity: 1024, droppedOperational: 0 },
      exporters: emptyExporters,
    },
    degraded: {
      object: 'control_status', apiVersion: 1, mode: 'local-required', local: 'degraded', mutationReady: false, unsafeOverride: false,
      writer: owned, journal: fullJournal,
      queues: { auditQueueDepth: 1024, auditQueueCapacity: 1024, operationalQueueDepth: 512, operationalQueueCapacity: 1024, droppedOperational: 37 },
      exporters: [{ id: 'local-console-control-events', origin: 'http://127.0.0.1:3000', state: 'backpressure', lagSeconds: 42, queueDepth: 900 }],
    },
    off: {
      object: 'control_status', apiVersion: 1, mode: 'off', local: 'off', mutationReady: false, unsafeOverride: true,
      writer: { owned: false, conflict: false, ownerNodeId: null, ownerReplicaId: null, ownerLanguage: null, lastHeartbeatAt: null },
      journal: { journalId: null, generation: null, retainedFromSequence: null, retainedToSequence: null, segments: 0, bytes: 0, oldestEventAgeSeconds: null },
      queues: { auditQueueDepth: 0, auditQueueCapacity: 0, operationalQueueDepth: 0, operationalQueueCapacity: 0, droppedOperational: 0 },
      exporters: emptyExporters,
    },
    // Another live process (here a Rust gateway) owns the store's single-writer
    // lock: this process serves reads but refuses mutations until the owner releases.
    writer_conflict: {
      object: 'control_status', apiVersion: 1, mode: 'local-required', local: 'on', mutationReady: false, unsafeOverride: false,
      writer: { owned: false, conflict: true, ownerNodeId: 'node_other', ownerReplicaId: 'replica_other', ownerLanguage: 'rust', lastHeartbeatAt: '2026-07-18T00:00:05.000Z' },
      journal: fullJournal,
      queues: { auditQueueDepth: 0, auditQueueCapacity: 1024, operationalQueueDepth: 0, operationalQueueCapacity: 1024, droppedOperational: 0 },
      exporters: emptyExporters,
    },
  };

  writeJson(join(VECTORS_DIR, 'ts-compiled', 'control-events', 'events.json'), {
    note:
      'Control-plane event (OBS0) conformance golden. Each `valid[].event` is the exact wire shape ' +
      'a conformant producer emits and validators must accept; each `invalid[].event` must be REJECTED. ' +
      'The envelope + every data variant is a strict allowlist — no body/argv/headers/prompt/response/' +
      'config/attributes key is representable. TypeScript is the conformance canon (Rust/Python consume this). ' +
      'The vocabulary lists are the core vocabulary; the schema also carries User Management, whose ' +
      'vocabulary and cases are in user-management.json. ' +
      'Generated from packages/_test-suite/src/export-conformance.ts against gateway-dashboard control-event types.',
    schema: 'schemas/ts-compiled/control-events/control-event.schema.json',
    schemaVersion: 1,
    forbiddenDataKeys: [...FORBIDDEN_DATA_KEYS],
    auditActions: [...CONTROL_CORE_VOCABULARY.actions],
    terminalOutcomes: [...CONTROL_TERMINAL_OUTCOMES],
    // Published for the same reason `auditActions` is: the ports cross-check
    // their own arrays against it. Added with `master-key rotate`, whose `masterKeyVerifier`
    // member is load-bearing (a rotate's revisions coincide, so `changedFields`
    // is the only in-event signal of the change).
    changedFields: [...CONTROL_CORE_VOCABULARY.changedFields],
    auditEventTypes: [...CONTROL_CORE_VOCABULARY.auditEventTypes],
    valid,
    invalid,
    status,
  });
}

const CONFORMANCE_NODE = { nodeId: 'node_conformance', replicaId: 'replica_conformance', cellId: null, region: null } as const;

// A deterministic stand-in for the journal's HMAC fingerprint of a principal.
function conformanceFingerprint(label: string): string {
  return createHash('sha256').update(label).digest('hex');
}

// User Management's additions, in a file of their own, so `events.json` keeps
// the core vocabulary. Every id
// below is a well-formed public id: key ids are bare ULIDs, everything else
// carries its registered prefix.
function exportUserManagementControlEventGolden(): void {
  const node = CONFORMANCE_NODE;
  const scope = { tenantId: null, workspaceId: null };
  const managementKeyId = '01J9ZX00000000000000000MK1';
  const userId = 'usr_01J9ZX000000000000000000A1';
  const otherUserId = 'usr_01J9ZX000000000000000000A2';
  const invitedUserId = 'usr_01J9ZX000000000000000000A3';
  const sessionId = 'ses_01J9ZX000000000000000000S1';
  const masterSessionId = 'ses_01J9ZX000000000000000000S2';
  const personalTokenId = '01J9ZX000000000000000000PT';
  const workspaceId = 'ws_01J9ZX000000000000000000W1';
  const stagedId = 'stg_q0Vb3nX9kD2mL7pR4tW8yZ';
  const managementKeyActor = { kind: 'management_key', id: managementKeyId, authMethod: 'bearer' } as const;
  const sessionUserActor = { kind: 'user', id: userId, authMethod: 'session', credentialId: sessionId } as const;
  const tokenUserActor = { kind: 'user', id: userId, authMethod: 'bearer', credentialId: personalTokenId } as const;
  const masterSessionActor = { kind: 'master_key', id: conformanceFingerprint('principal_hmac_conformance'), authMethod: 'session', credentialId: masterSessionId } as const;
  const systemActor = { kind: 'system', id: null, authMethod: 'none' } as const;
  const accessRevisions = {
    before: 'access.v1:7a1c2f0e-5b1d-4c7a-9e2f-0d4b6a8c1e3f:41',
    candidate: 'access.v1:7a1c2f0e-5b1d-4c7a-9e2f-0d4b6a8c1e3f:0b9f4c1e-8d2a-4e6b-a1c3-5f7d9e2b4a60',
  };
  let sequence = 300;
  const envelope = (eventId: string, occurredAt: string): Pick<ControlEvent, 'schemaVersion' | 'eventVersion' | 'eventId' | 'journalId' | 'sequence' | 'occurredAt' | 'recordedAt' | 'node'> => ({
    schemaVersion: 1, eventVersion: 1, eventId, journalId: 'jnl_conformance', sequence: sequence++,
    occurredAt, recordedAt: occurredAt.replace(/\.\d{3}Z$/u, '.004Z'), node,
  });

  const valid: ReadonlyArray<{ name: string; event: ControlEvent }> = [
    {
      name: 'change-completed-management-key-actor-inference-key-create',
      event: {
        ...envelope('e1000000-0000-4000-8000-000000000001', '2026-09-29T09:00:00.000Z'),
        eventType: 'control.change.completed', category: 'audit', severity: 'info', source: 'control_http', scope,
        actor: managementKeyActor,
        correlation: { operationId: 'op_um_1', requestId: 'req_um_1' },
        resource: { type: 'inference_key', id: '01J9ZX000000000000000000K1' },
        revisions: accessRevisions,
        data: { action: 'inference_key.create', outcome: 'committed', changedFields: ['name', 'grants', 'heldBy'] },
      },
    },
    {
      name: 'change-requested-user-session-actor-roles-set',
      event: {
        ...envelope('e1000000-0000-4000-8000-000000000002', '2026-09-29T09:01:00.000Z'),
        eventType: 'control.change.requested', category: 'audit', severity: 'info', source: 'control_http', scope,
        actor: sessionUserActor,
        correlation: { operationId: 'op_um_2', requestId: 'req_um_2' },
        resource: { type: 'user', id: otherUserId },
        data: { action: 'user.roles_set', changedFields: ['roleAssignments'] },
      },
    },
    {
      name: 'change-completed-user-personal-token-actor-management-key-rotate',
      event: {
        ...envelope('e1000000-0000-4000-8000-000000000003', '2026-09-29T09:02:00.000Z'),
        eventType: 'control.change.completed', category: 'audit', severity: 'info', source: 'control_http', scope,
        actor: tokenUserActor,
        correlation: { operationId: 'op_um_3' },
        resource: { type: 'management_key', id: personalTokenId },
        data: { action: 'management_key.rotate', outcome: 'committed', changedFields: ['secretGeneration'] },
      },
    },
    {
      name: 'change-completed-master-key-session-actor-identity-settings-update',
      event: {
        ...envelope('e1000000-0000-4000-8000-000000000004', '2026-09-29T09:03:00.000Z'),
        eventType: 'control.change.completed', category: 'audit', severity: 'info', source: 'control_http', scope,
        actor: masterSessionActor,
        correlation: { operationId: 'op_um_4' },
        resource: { type: 'identity_settings', id: 'set_default' },
        data: { action: 'identity_settings.update', outcome: 'committed', changedFields: ['identitySettings'] },
      },
    },
    {
      name: 'change-completed-invite-accept-by-the-new-user',
      event: {
        ...envelope('e1000000-0000-4000-8000-000000000005', '2026-09-29T09:04:00.000Z'),
        eventType: 'control.change.completed', category: 'audit', severity: 'info', source: 'control_http', scope,
        actor: { kind: 'user', id: invitedUserId, authMethod: 'none' },
        correlation: { operationId: 'op_um_5' },
        resource: { type: 'invite', id: 'inv_01J9ZX000000000000000000V1' },
        data: { action: 'invite.accept', outcome: 'committed', changedFields: ['status'] },
      },
    },
    // An identity provider's SCIM push, recorded by its provider id.
    {
      name: 'change-completed-identity-provider-scim-push',
      event: {
        ...envelope('e1000000-0000-4000-8000-000000000014', '2026-09-29T09:09:00.000Z'),
        eventType: 'control.change.completed', category: 'audit', severity: 'info', source: 'control_http', scope,
        actor: { kind: 'identity_provider', id: 'entra', authMethod: 'bearer' },
        correlation: { operationId: 'op_um_14' },
        resource: { type: 'scim_user', id: 'scu_01J9ZX000000000000000000P1' },
        data: { action: 'scim_user.update', outcome: 'committed', changedFields: ['provisioning', 'status'], reasonCode: 'scim_sync' },
      },
    },
    // A provider's SCIM group push, which moves its members' roles and group default budgets in the same commit.
    {
      name: 'change-completed-identity-provider-scim-group-push',
      event: {
        ...envelope('e1000000-0000-4000-8000-000000000015', '2026-09-29T09:09:30.000Z'),
        eventType: 'control.change.completed', category: 'audit', severity: 'info', source: 'control_http', scope,
        actor: { kind: 'identity_provider', id: 'entra', authMethod: 'bearer' },
        correlation: { operationId: 'op_um_15' },
        resource: { type: 'scim_group', id: 'scg_01J9ZX000000000000000000P1' },
        data: { action: 'scim_group.update', outcome: 'committed', changedFields: ['provisioning', 'roleAssignments', 'budgetLimit'], reasonCode: 'scim_sync' },
      },
    },
    // A workspace action, scoped to the workspace it changed.
    {
      name: 'change-completed-workspace-create-scoped',
      event: {
        ...envelope('e1000000-0000-4000-8000-000000000008', '2026-09-29T09:07:00.000Z'),
        eventType: 'control.change.completed', category: 'audit', severity: 'info', source: 'control_http',
        scope: { tenantId: null, workspaceId },
        actor: sessionUserActor,
        correlation: { operationId: 'op_um_8' },
        resource: { type: 'workspace', id: workspaceId },
        data: { action: 'workspace.create', outcome: 'committed', changedFields: ['workspaceName', 'workspaceSlug'] },
      },
    },
    {
      name: 'change-reconciled-access-store-intent',
      event: {
        ...envelope('e1000000-0000-4000-8000-000000000009', '2026-09-29T09:08:00.000Z'),
        eventType: 'control.change.reconciled', category: 'audit', severity: 'info', source: 'reconciler', scope,
        actor: systemActor,
        correlation: { operationId: 'op_um_1', causationEventId: 'e1000000-0000-4000-8000-000000000001' },
        data: { action: 'inference_key.create', priorEventId: 'e1000000-0000-4000-8000-000000000001', resolution: 'committed' },
      },
    },
    {
      name: 'auth-succeeded-password-session',
      event: {
        ...envelope('e1000000-0000-4000-8000-000000000010', '2026-09-29T09:09:00.000Z'),
        eventType: 'control.auth.succeeded', category: 'audit', severity: 'info', source: 'control_http', scope,
        actor: sessionUserActor,
        correlation: { operationId: 'op_um_10', requestId: 'req_um_10' },
        data: { method: 'password' },
      },
    },
    {
      name: 'auth-succeeded-oidc-with-provider',
      event: {
        ...envelope('e1000000-0000-4000-8000-000000000011', '2026-09-29T09:10:00.000Z'),
        eventType: 'control.auth.succeeded', category: 'audit', severity: 'info', source: 'control_http', scope,
        actor: sessionUserActor,
        correlation: { operationId: 'op_um_11' },
        data: { method: 'oidc', providerId: 'okta' },
      },
    },
    {
      name: 'session-revoked-by-an-admin',
      event: {
        ...envelope('e1000000-0000-4000-8000-000000000012', '2026-09-29T09:11:00.000Z'),
        eventType: 'control.session.revoked', category: 'audit', severity: 'info', source: 'control_http', scope,
        actor: sessionUserActor,
        correlation: { operationId: 'op_um_12' },
        resource: { type: 'session', id: 'ses_01J9ZX000000000000000000S3' },
        data: { reasonCode: 'admin' },
      },
    },
    // A person's token stages a binding change for them to approve; install-scoped, ids and a count only.
    {
      name: 'approval-requested-by-a-personal-token',
      event: {
        ...envelope('e1000000-0000-4000-8000-000000000016', '2026-09-29T09:11:30.000Z'),
        eventType: 'control.approval.requested', category: 'audit', severity: 'info', source: 'control_http', scope,
        actor: tokenUserActor,
        correlation: { operationId: 'op_um_16' },
        resource: { type: 'staged_change', id: stagedId },
        data: { stagedId, operation: 'idp_bindings', workspaceIds: [workspaceId, 'ws_default'], editCount: 3, keyId: personalTokenId },
      },
    },
    {
      name: 'approval-resolved-denied-in-the-dashboard',
      event: {
        ...envelope('e1000000-0000-4000-8000-000000000017', '2026-09-29T09:12:00.000Z'),
        eventType: 'control.approval.resolved', category: 'audit', severity: 'info', source: 'control_http', scope,
        actor: sessionUserActor,
        correlation: { operationId: 'op_um_17' },
        resource: { type: 'staged_change', id: stagedId },
        data: { stagedId, operation: 'idp_bindings', outcome: 'denied', keyId: personalTokenId },
      },
    },
    // The approved batch commits as one install-scoped change, carrying the staged change and every edit.
    {
      name: 'change-completed-applies-a-staged-batch',
      event: {
        ...envelope('e1000000-0000-4000-8000-000000000018', '2026-09-29T09:12:30.000Z'),
        eventType: 'control.change.completed', category: 'audit', severity: 'info', source: 'control_http', scope,
        actor: sessionUserActor,
        correlation: { operationId: 'op_um_18' },
        resource: { type: 'staged_change', id: stagedId },
        data: {
          action: 'workspace.idp_bindings_update', outcome: 'committed', changedFields: ['idpBindings'],
          staged: {
            id: stagedId, by: { keyId: personalTokenId }, workspaceIds: [workspaceId, 'ws_default'],
            edits: [
              { workspaceId, change: 'added', providerId: 'okta', group: 'engineering', role: 'developer', budget: { window: 'month', limitNanoUsd: 50_000_000_000 } },
              { workspaceId: 'ws_default', change: 'changed', providerId: 'okta', group: 'support', role: 'viewer', before: { role: 'developer' } },
              { workspaceId: 'ws_default', change: 'removed', providerId: 'okta', group: 'contractors', role: 'viewer' },
            ],
          },
        },
      },
    },
    {
      name: 'auth-denied-coalesced-anonymous',
      event: {
        ...envelope('e1000000-0000-4000-8000-000000000013', '2026-09-29T09:13:00.000Z'),
        eventType: 'control.auth.denied', category: 'audit', severity: 'warning', source: 'control_http', scope,
        actor: systemActor,
        correlation: { operationId: 'op_um_13' },
        data: { routeTemplate: '/auth/v1/session', reasonCode: 'invalid_credentials', count: 1873, firstAt: '2026-09-29T09:12:00.101Z', lastAt: '2026-09-29T09:12:59.874Z' },
      },
    },
  ];

  const base = valid[0]!.event;
  const withActor = (actor: unknown): unknown => ({ ...base, actor });
  const signIn = valid.find((c) => c.name === 'auth-succeeded-password-session')!.event;
  const revoked = valid.find((c) => c.name === 'session-revoked-by-an-admin')!.event;
  const denied = valid.find((c) => c.name === 'auth-denied-coalesced-anonymous')!.event;
  const requested = valid.find((c) => c.name === 'approval-requested-by-a-personal-token')!.event;
  const resolved = valid.find((c) => c.name === 'approval-resolved-denied-in-the-dashboard')!.event;
  const applied = valid.find((c) => c.name === 'change-completed-applies-a-staged-batch')!.event;
  const appliedStaged = (applied.data as ControlChangeCompletedData).staged!;
  const withEdit = (edit: Record<string, unknown>): unknown => ({ ...applied, data: { ...applied.data, staged: { ...appliedStaged, edits: [edit] } } });
  const invalid: ReadonlyArray<{ name: string; reason: string; event: unknown }> = [
    { name: 'management-key-actor-with-a-user-id', reason: 'a management_key actor is recorded by its bare key id', event: withActor({ ...managementKeyActor, id: userId }) },
    { name: 'user-actor-with-a-bare-key-id', reason: 'a user actor is recorded by its usr_ id', event: withActor({ kind: 'user', id: managementKeyId, authMethod: 'bearer' }) },
    { name: 'user-actor-with-a-fingerprint', reason: 'a user actor is recorded by its public id, never a fingerprint', event: withActor({ kind: 'user', id: conformanceFingerprint('someone'), authMethod: 'none' }) },
    { name: 'management-key-actor-with-a-null-id', reason: 'a management_key actor always names its key', event: withActor({ ...managementKeyActor, id: null }) },
    { name: 'master-key-actor-with-a-non-fingerprint-id', reason: 'a master_key actor id is null or a fingerprint', event: withActor({ kind: 'master_key', id: 'principal_hmac_conformance', authMethod: 'bearer' }) },
    { name: 'identity-provider-actor-with-a-user-id', reason: 'an identity_provider actor is recorded by its provider id', event: withActor({ kind: 'identity_provider', id: userId, authMethod: 'bearer' }) },
    { name: 'unknown-actor-kind', reason: 'actor.kind is a closed enum', event: withActor({ kind: 'service', id: null, authMethod: 'none' }) },
    { name: 'unknown-auth-method', reason: 'actor.authMethod is a closed enum', event: withActor({ ...managementKeyActor, authMethod: 'cookie' }) },
    { name: 'malformed-credential-id', reason: 'credentialId is a ses_ id or a bare key id', event: withActor({ ...sessionUserActor, credentialId: 'key_01J9ZX000000000000000000S1' }) },
    { name: 'session-actor-without-a-credential-id', reason: 'a session actor names its ses_ credentialId', event: withActor({ kind: 'user', id: userId, authMethod: 'session' }) },
    { name: 'session-credential-on-a-bearer-actor', reason: 'a ses_ credentialId belongs to a session actor', event: withActor({ ...managementKeyActor, credentialId: sessionId }) },
    { name: 'personal-token-credential-on-a-management-key', reason: 'a key-id credentialId is a user\'s personal token', event: withActor({ ...managementKeyActor, credentialId: personalTokenId }) },
    { name: 'credential-id-on-an-operator', reason: 'an operator carries no credentialId', event: withActor({ kind: 'operator', id: null, authMethod: 'none', credentialId: personalTokenId }) },
    { name: 'unknown-actor-key-email', reason: 'the actor is a strict allowlist; an email never rides it', event: withActor({ ...sessionUserActor, email: 'priya@example.com' }) },
    { name: 'unknown-user-management-action', reason: 'action not in the audit-action enum', event: { ...base, data: { action: 'user.nuke', outcome: 'committed' } } },
    { name: 'auth-succeeded-unknown-method', reason: 'data.method is a closed enum', event: { ...signIn, data: { method: 'magic_link' } } },
    { name: 'auth-succeeded-carries-an-email', reason: 'sign-in data names only its method and provider', event: { ...signIn, data: { method: 'password', email: 'priya@example.com' } } },
    { name: 'auth-succeeded-on-the-operational-plane', reason: 'a security event is an audit event', event: { ...signIn, category: 'operational' } },
    { name: 'session-revoked-unknown-reason', reason: 'data.reasonCode is a closed enum', event: { ...revoked, data: { reasonCode: 'expired' } } },
    { name: 'session-revoked-without-its-session', reason: 'a revoked session names itself as the resource', event: { ...revoked, resource: { type: 'user', id: userId } } },
    { name: 'approval-requested-carries-a-group-name', reason: 'a staged change\'s request names ids and a count, never the bindings', event: { ...requested, data: { ...requested.data, group: 'engineering' } } },
    { name: 'approval-requested-without-its-staged-change', reason: 'a staged change\'s events name it as their resource', event: { ...requested, resource: { type: 'workspace', id: workspaceId } } },
    { name: 'approval-resolved-unknown-outcome', reason: 'data.outcome is a closed enum', event: { ...resolved, data: { ...resolved.data, outcome: 'approved' } } },
    { name: 'staged-batch-on-a-workspace-resource', reason: 'a change that applies a staged change names it as its resource', event: { ...applied, resource: { type: 'workspace', id: workspaceId } } },
    { name: 'staged-batch-unknown-edit-kind', reason: 'a staged edit is added, changed or removed', event: withEdit({ ...appliedStaged.edits[0], change: 'renamed' }) },
    { name: 'staged-batch-added-binding-with-a-before', reason: 'only a changed binding names what it was', event: withEdit({ ...appliedStaged.edits[0], before: { role: 'viewer' } }) },
    { name: 'auth-denied-request-path-with-an-email', reason: 'a denial names its route template, never the request path', event: { ...denied, data: { ...denied.data, routeTemplate: '/auth/v1/reset/priya@example.com' } } },
    { name: 'auth-denied-free-text-reason', reason: 'a denial reason is a snake_case code', event: { ...denied, data: { ...denied.data, reasonCode: 'Wrong password for priya' } } },
  ];

  writeJson(join(VECTORS_DIR, 'ts-compiled', 'control-events', 'user-management.json'), {
    note:
      'User Management control-event conformance golden: its vocabulary, actors and security events. ' +
      'Same contract as events.json: each `valid[].event` must be accepted and each `invalid[].event` rejected. ' +
      'TypeScript-only for now: the Rust and Python ports have not taken this vocabulary (docs/ts-first-ledger.md). ' +
      'Generated from packages/_test-suite/src/export-conformance.ts against gateway-dashboard control-event types.',
    schema: 'schemas/ts-compiled/control-events/control-event.schema.json',
    schemaVersion: 1,
    vocabulary: {
      actorKinds: [...USER_MANAGEMENT_VOCABULARY.actorKinds],
      authMethods: [...USER_MANAGEMENT_VOCABULARY.authMethods],
      auditEventTypes: [...USER_MANAGEMENT_VOCABULARY.auditEventTypes],
      authSucceededMethods: [...CONTROL_AUTH_SUCCEEDED_METHODS],
      sessionRevokedReasons: [...CONTROL_SESSION_REVOKED_REASONS],
      approvalOperations: [...CONTROL_APPROVAL_OPERATIONS],
      approvalOutcomes: [...CONTROL_APPROVAL_OUTCOMES],
      resourceTypes: [...USER_MANAGEMENT_VOCABULARY.resourceTypes],
      actions: [...USER_MANAGEMENT_VOCABULARY.actions],
      changedFields: [...USER_MANAGEMENT_VOCABULARY.changedFields],
    },
    idPatterns: {
      managementKeyId: CONTROL_KEY_ID_PATTERN.source,
      userId: CONTROL_USER_ID_PATTERN.source,
      sessionId: CONTROL_SESSION_ID_PATTERN.source,
      workspaceId: CONTROL_WORKSPACE_ID_PATTERN.source,
      stagedChangeId: CONTROL_STAGED_CHANGE_ID_PATTERN.source,
      credentialId: CONTROL_CREDENTIAL_ID_PATTERN.source,
      fingerprint: CONTROL_FINGERPRINT_ID_PATTERN.source,
    },
    valid,
    invalid,
  });
}

// ── Main ──────────────────────────────────────────────────────────────────
// Hand-authored security vectors and the frozen pre-verifier config store are
// retained byte-for-byte. Current TypeScript host vectors live in ts-compiled/.
export const NOT_EXPORTER_OWNED: readonly string[] = [
  'aws-event-stream',
  'aws-sigv4',
  'credential-envelope',
  'snowflake-keypair-jwt',
  'verifier-root',
  'config-store',
];

// How every SDK mints for a workload identity principal: the reviewed bindings,
// and cases written by hand beside the minter.
function exportWorkloadIdentityVectors(): void {
  writeJson(join(VECTORS_DIR, 'workload-identity', 'minting.json'), {
    note: WORKLOAD_IDENTITY_VECTOR_NOTE,
    bindings: toJson(workloadIdentityBindings),
    principals: WORKLOAD_IDENTITY_PRINCIPAL_CASES,
    scripts: WORKLOAD_IDENTITY_SCRIPTS,
  });
}

// How a request names its providers and how a follow-up turn retries one in
// place (spec/failover.md). The cases and their expected values are written by
// hand beside the engine; every engine runs them.
function exportProviderRoutingVectors(): void {
  const dir = join(VECTORS_DIR, 'provider-routing');
  writeJson(join(dir, 'header-grammar.json'), {
    note: 'Provider id lists: the x-tokedex-provider and x-tokedex-provider-order header values, and the SDK options carrying either as a list. Split a header on commas and trim each id; parse a list as given. Return expected.ids exactly, or refuse with 400 invalid_request whose param is the header that carried the value. A case binds every header in headers, or both when it has none.',
    headers: PROVIDER_ID_LIST_HEADERS,
    cases: toJson(PROVIDER_ID_LIST_CASES),
  });
  writeJson(join(dir, 'order.json'), {
    note: 'The deployments one call tries in one DeploymentGroup. members are the Group\'s serving members in base order. Refuse an order, then a pin, naming an id outside known (unknown-provider: 400 invalid_request with param); stable-sort the members by their provider\'s position in order, unnamed providers after in base order; keep only the pin\'s providers (provider-not-served: 422 when none is left); a continuation bound to a deployment tries that deployment alone, whatever the order.',
    cases: toJson(PROVIDER_ORDER_CASES),
  });
  writeJson(join(dir, 'follow-up-turn.json'), {
    note: 'Whether a request is a follow-up turn. canonical cases give the canonical request; continuation marks a call resuming a serving receipt, a continuation lease or restored tool custody. dialects cases give a public request body that the dialect\'s own public request decoder decodes first.',
    canonical: toJson(FOLLOW_UP_TURN_CASES.canonical),
    dialects: toJson(FOLLOW_UP_TURN_CASES.dialects),
  });
  writeJson(join(dir, 'follow-up-retry.json'), {
    note: 'After one failed native call, whether to retry the same deployment (action retry, after waitMs) or move on to the failover rules that apply without retries. The rules apply in the order spec/failover.md lists them.',
    maxNativeCallsPerRequest: 16,
    cases: toJson(FOLLOW_UP_RETRY_CASES),
  });
  writeJson(join(dir, 'retry-after.json'), {
    note: 'A provider\'s Retry-After header value as the milliseconds it asks to wait, read at now (milliseconds since the epoch). Unsigned decimal seconds (digits, with an optional fraction of at least one digit) round to the millisecond, after trimming surrounding space; an HTTP date in IMF-fixdate, RFC 850 or asctime form, case-sensitive and in GMT, counts from now, and a date already past is 0. Any other value, null included, is no Retry-After: expectedMs is null and the backoff applies.',
    now: RETRY_AFTER_NOW,
    cases: toJson([...RETRY_AFTER_DELAY_CASES, ...RETRY_AFTER_DATE_CASES, ...RETRY_AFTER_REFUSED_CASES]),
    retryAfterMs: {
      note: 'Anthropic\'s retry-after-ms header value as milliseconds to wait: the same unsigned decimals, after trimming surrounding space, rounded to the millisecond. Any other value, null included, is no hint (expectedMs null), and Retry-After is read instead.',
      cases: toJson(RETRY_AFTER_MS_CASES),
    },
  });
}

/** Every file the export writes: absolute path to exact content. */
export async function conformanceVectorFiles(): Promise<ReadonlyMap<string, string>> {
  written.clear();
  const allFixtures: readonly ContractFixtures[] = [
    openAiContractFixtures,
    anthropicContractFixtures,
    googleContractFixtures,
    localLlmContractFixtures,
    bedrockConverseContractFixtures,
  ];

  const manifest: Array<{ provider: string; suites: string[] }> = [];
  for (const f of allFixtures) manifest.push({ provider: f.name, suites: exportProvider(f) });

  exportSchemaGoldens();
  exportGoogleReasoningSignatureVectors();
  // Reviewed tenant endpoint templates: each case renders its origin or is refused.
  writeJson(join(VECTORS_DIR, 'tenant-slots', 'grammar.json'), {
    note: 'Tenant endpoint slot grammar. Resolve each origin against its slots, reading each reference from environment; render expected.origin exactly, or refuse. Each reference is read once, however often its slot repeats.',
    cases: toJson(TENANT_SLOT_CASES),
  });
  exportProviderRoutingVectors();
  exportWorkloadIdentityVectors();
  // The reviewed Vertex rows. Python and Rust keep their own copy, checked against this one.
  writeJson(join(VECTORS_DIR, 'vertex', 'host-rows.json'), {
    note: 'Reviewed Vertex AI host rows. A deployment naming a row\'s implementation must carry its providerId, ProviderTenant and credential, one template\'s origin and slots with exactly that template\'s slot references, the row\'s native transport, the row\'s dialect on every operation, and exactly authProfile. reservedCredential is read only as these rows\' primary credential: never as another deployment\'s credential, companion or slot.',
    reservedCredential: VERTEX_HOSTS[0].credential,
    authProfileId: VERTEX_SERVICE_ACCOUNT_PROFILE_ID,
    authProfile: toJson(VERTEX_SERVICE_ACCOUNT_PROFILE),
    rows: toJson(VERTEX_HOSTS.map(({ authProfiles: _authProfiles, ...row }) => row)),
  });
  // The reviewed Snowflake Chat row. Python and Rust keep their own copy, checked against this one.
  const snowflake = openAiCompatibleHost('snowflake')!;
  writeJson(join(VECTORS_DIR, 'snowflake', 'host-row.json'), {
    note: 'The reviewed Snowflake Cortex Chat row. A deployment naming implementationId must carry its providerId, ProviderTenant and credential, exactly its origin and slots with exactly its slot references, no native transport, providerDialectId on every operation, and exactly authProfile. Each reservedCredentials name is read only by this implementation: never as another deployment\'s credential or companion, and never as a slot.',
    implementationId: `${snowflake.providerId}.openai-compatible`,
    providerId: snowflake.providerId,
    providerTenantId: `${snowflake.providerId}-default`,
    credential: snowflake.credential,
    reservedCredentials: [snowflake.credential, ...(snowflake.authProfile?.type === 'snowflake-keypair-jwt' ? [snowflake.authProfile.userReference] : [])],
    origin: snowflake.origin,
    pathPrefix: snowflake.pathPrefix,
    slots: toJson(snowflake.slots),
    slotResolverRefs: toJson(snowflake.slotResolverRefs),
    providerDialectId: 'openai.chat-completions',
    maxTokensField: snowflake.maxTokensField,
    authProfileId: `${snowflake.providerId}.${snowflake.authProfile!.type}`,
    authProfile: toJson(snowflake.authProfile),
  });
  exportConfigStoreGolden();
  exportGatewayStatusGolden();
  exportMasterKeyRotationGolden();
  exportAccessTokenGolden();
  exportObservabilityConsoleOtlpGolden();
  exportObservabilityOtlpBehaviorGolden();
  exportObservabilityDefaultEnablementGolden();
  exportObservabilityRequestOptOutGolden();
  exportObservabilityReadDtoGolden();
  await exportObservabilityAttributionReadDtos(VECTORS_DIR, writeJson);
  exportControlEventGolden();
  exportUserManagementControlEventGolden();
  exportGatewayDialectVectors();
  exportOpenAiChatContentPartVectors();
  await exportRunVectors(VECTORS_DIR, writeJson);

  // Rotating-resolver redaction — shared wire data + the byte-exact
  // expected safe message and closed policy every language's harness asserts.
  writeJson(join(VECTORS_DIR, 'credential-redaction.json'), {
    note:
      'Rotating-resolver credential-redaction vectors. Consumed by each ' +
      "language's rotating-resolver harness; messagePolicy and expectedMessage are asserted byte-exactly.",
    vectors: CREDENTIAL_REDACTION_VECTORS,
  });

  writeJson(join(VECTORS_DIR, 'index.json'), {
    note: 'Conformance vector manifest. Generated by packages/_test-suite/src/export-conformance.ts.',
    providers: manifest,
    schemaGoldens: 'json-schema/strict-patch.json',
    tsCompiled: {
      configStore: 'ts-compiled/config-store/store-v2.json',
      gatewayStatus: 'ts-compiled/gateway-status/status.json',
      masterKeyRotation: 'ts-compiled/master-key-rotate/rotation.json',
      controlEvents: 'ts-compiled/control-events/events.json',
      controlEventSchema: '../schemas/ts-compiled/control-events/control-event.schema.json',
    },
    observabilityConsoleOtlp: 'observability/console-otlp.json',
    observabilityOtlpBehavior: 'observability/otlp-behavior.json',
    observabilityDefaultEnablement: 'observability/default-enablement.json',
    observabilityRequestOptOut: 'observability/request-opt-out.json',
    observabilityReadDtos: 'observability/read-dtos.json',
    credentialRedaction: 'credential-redaction.json',
    run: 'run/index.json',
    gatewayDialects: 'gateway-dialects/index.json',
    openAiChatContentParts: 'openai-chat/content-parts.json',
    googleReasoningSignatures: 'canonical/google-reasoning-signature.json',
  });

  return new Map(written);
}
