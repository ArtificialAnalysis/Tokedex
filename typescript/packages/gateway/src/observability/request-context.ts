import type { EnvSource } from '@tokedex/engine';
import { redactSecretsInValue } from '@tokedex/core';
import type { ProviderKeyAttemptRecord } from '../logging/logger.js';
import { parseGatewayBearerAuthorization } from '@tokedex/ports/gateway-credentials';
import { verifyMasterKey } from '../auth/master-key.js';
import type { GatewayConfig } from '../config/types.js';
import { otelAttributionOf, type AttributedKey } from './attribution.js';
import { createHash } from 'node:crypto';
import { fingerprintSecret, type ObservabilityRequestContext, type RequestSession } from './observability-recorder.js';

// Raw-preservation record for replay/audit. Captured at the EDGE:
// `originalRequest` is the verbatim inbound body; `originalResponse` is the
// raw upstream response (present only when the provider's response-side
// `keepRaw` is enabled, which an audit sink turns on).
export interface SourceRecord {
  readonly providerKeyAttempts?: readonly ProviderKeyAttemptRecord[];
  readonly id: string;
  readonly provider: string;
  readonly endpoint: 'responses' | 'chat_completions' | 'messages' | 'generate_content';
  readonly originalRequest: unknown;
  readonly originalResponse?: unknown;
  /**
   * The gateway records a stream's native events as `originalResponse`.
   * Set when those events are not the whole stream: it ended before its
   * terminal event (cancelled, or failed after its first frame), or its events
   * outgrew the bounded audit capture.
   */
  readonly originalResponseIncomplete?: true;
}

export type AuditSink = (record: SourceRecord) => void;

// Tri-state parse for the trace-observation override header. `undefined`
// (header absent OR unrecognized value) means "no override"; an explicit value
// forces observation on/off for this request.
function parseTraceOverride(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on') return true;
  if (normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off') return false;
  return undefined;
}

// The per-request observability decision, a pure function so both the request
// path and the conformance exporter resolve it through the same code.
export interface RequestTraceHeaders {
  readonly trace: string | undefined;
  readonly traceEnabled: string | undefined;
  readonly traceText: string | undefined;
}

export interface RequestTraceDecision {
  // Whether this request is recorded at all (span + timeline).
  readonly traceEnabled: boolean;
  // The per-request text-capture opt-in. Independent of observation and
  // useless on its own: the server-side text-capture switch must also be on.
  readonly captureText: boolean;
}

export function resolveRequestTrace(
  headers: RequestTraceHeaders,
  traceDefault: boolean,
  observabilityEnabled: boolean
): RequestTraceDecision {
  const captureText = parseTraceOverride(headers.traceText) === true;
  if (!observabilityEnabled) return { traceEnabled: false, captureText };
  const traceOverride = parseTraceOverride(headers.trace) ?? parseTraceOverride(headers.traceEnabled);
  return { traceEnabled: traceOverride ?? traceDefault, captureText };
}

function tagsFromHeader(value: string | undefined): ReadonlyArray<string> | undefined {
  if (value === undefined) return undefined;
  const tags = value
    .split(',')
    .map((tag) => tag.trim())
    .filter((tag) => tag !== '');
  return tags.length > 0 ? tags : undefined;
}

// The client headers a session is grouped by, in order; the first present wins:
// - the gateway's own;
// - those the recorded coding clients send on every request
//   (conformance/fixtures/cli_protocol_turns.json, request-session.fixtures.json);
// - those other clients send by default: OpenCode 2 to every provider (a
//   subagent's request carries its parent session's id, so it joins that session),
//   goose, and LiteLLM's and Helicone's session headers, which OpenHands and
//   other agent SDKs send;
// - last, the generic `x-session-id`, which OpenCode also sends: OpenCode 1
//   sends only that to providers other than its own.
const SESSION_HEADERS: ReadonlyArray<readonly [string, RequestSession['source']]> = [
  ['x-tokedex-trajectory-id', 'header'],
  ['x-claude-code-session-id', 'claude-code'],
  ['session-id', 'codex'],
  ['thread-id', 'codex'],
  ['x-opencode-session', 'opencode'],
  // Grok Build's session id is empty on the request that titles a new session.
  ['x-grok-session-id', 'grok-build'],
  ['x-vibe-session-id', 'mistral-vibe'],
  // Mirror names its session in a header on Chat Completions only.
  ['x-mirror-session-id', 'mirror'],
  ['agent-session-id', 'goose'],
  ['x-litellm-session-id', 'litellm'],
  ['helicone-session-id', 'helicone'],
  ['x-session-id', 'session-header'],
];

// Recorded clients that name their session only in the request body, known by
// the user agent they send. A body field names a session for these clients
// alone: other clients put an account in `metadata.user_id`, or one prompt
// cache key on every conversation.
const SESSION_BODY_IDS: ReadonlyArray<readonly [userAgentPrefix: string, RequestSession['source'], read: (body: Readonly<Record<string, unknown>>) => unknown]> = [
  // On Responses, Mirror's prompt cache key is the session's id.
  ['mirror-cli', 'mirror', (body) => body['prompt_cache_key']],
  // Kimi Code sends its session id as the Responses prompt cache key, or as Messages' metadata.user_id.
  ['kimi-code-cli/', 'kimi-code', (body) => body['prompt_cache_key'] ?? kimiMetadataSession(body['metadata'])],
];

function kimiMetadataSession(metadata: unknown): string | undefined {
  if (metadata === null || typeof metadata !== 'object') return undefined;
  const user = (metadata as Record<string, unknown>)['user_id'];
  return typeof user === 'string' && user.startsWith('session_') ? user : undefined;
}

// The client's id is kept for search up to this length; the session id hashes all of it.
const MAX_CLIENT_SESSION_ID_LENGTH = 256;

/** The tag a request carries when a connected coding agent sent it. */
const AGENT_TAG_PREFIX = 'agent:';

/**
 * The session a request belongs to: the id its client gave the session,
 * namespaced by who authenticated it, so two keys naming one id never share a
 * session and no caller can add to another's. Without a namespace (a caller
 * that did not authenticate) there is none.
 *
 * A coding agent that names no session (its request carries an `agent:` tag and
 * no session header) is grouped by its conversation's opening instead: the system
 * prompt and first user message every later request of the task repeats. Only
 * requests that offer tools are a task's turns; a side request such as a title
 * carries none, and joins no session rather than starting one of its own.
 */
export function requestSessionOf(header: (name: string) => string | undefined, namespace: string | undefined, body?: unknown): RequestSession | undefined {
  if (namespace === undefined) return undefined;
  const session = (source: RequestSession['source'], clientTrajectoryId: string): RequestSession => {
    const digest = createHash('sha256').update(namespace).update('\0').update(source).update('\0').update(clientTrajectoryId).digest('hex');
    return { id: `ses_${digest.slice(0, 32)}`, source, clientTrajectoryId: clientTrajectoryId.slice(0, MAX_CLIENT_SESSION_ID_LENGTH) };
  };
  let namesSessions = false;
  for (const [name, source] of SESSION_HEADERS) {
    const value = header(name);
    namesSessions ||= value !== undefined;
    const clientTrajectoryId = optionalHeader(value);
    if (clientTrajectoryId !== undefined) return session(source, clientTrajectoryId);
  }
  const fields = body !== null && typeof body === 'object' && !Array.isArray(body) ? body as Readonly<Record<string, unknown>> : undefined;
  if (fields === undefined) return undefined;
  const userAgent = header('user-agent') ?? '';
  for (const [prefix, source, read] of SESSION_BODY_IDS) {
    if (!userAgent.startsWith(prefix)) continue;
    const value = read(fields);
    const clientTrajectoryId = typeof value === 'string' ? optionalHeader(value) : undefined;
    if (clientTrajectoryId !== undefined) return session(source, clientTrajectoryId);
  }
  // A client that sends a session header but leaves it empty is between sessions.
  if (namesSessions || !Array.isArray(fields['tools']) || fields['tools'].length === 0) return undefined;
  const agent = tagsFromHeader(header('x-tokedex-tags'))?.find((tag) => tag.startsWith(AGENT_TAG_PREFIX));
  const opening = agent === undefined ? undefined : conversationOpening(fields);
  if (agent === undefined || opening === undefined) return undefined;
  const fingerprint = createHash('sha256').update(agent).update('\0').update(opening.system).update('\0').update(opening.user).digest('hex');
  return session('fingerprint', `fp_${fingerprint.slice(0, 32)}`);
}

/**
 * The session ID a custom model's server is sent: the session the request is
 * grouped by, so an upstream log matches Observability. A server that requires
 * one needs it on every request, so a client that names no session is known by
 * its conversation's opening. A request without one has no ID here.
 */
export async function upstreamSessionId(
  header: (name: string) => string | undefined,
  authorization: string | undefined,
  key: AttributedKey | undefined,
  body: unknown,
): Promise<string | undefined> {
  const token = parseGatewayBearerAuthorization(authorization);
  const namespace = sessionNamespaceOf(key === undefined ? undefined : otelAttributionOf(key), token === undefined ? undefined : await fingerprintSecret(token));
  const named = requestSessionOf(header, namespace, body);
  if (named !== undefined) return named.id;
  const opening = body === null || typeof body !== 'object' ? undefined : conversationOpening(body as Readonly<Record<string, unknown>>);
  if (namespace === undefined || opening === undefined) return undefined;
  const digest = createHash('sha256').update(namespace).update('\0opening\0').update(opening.system).update('\0').update(opening.user).digest('hex');
  return `ses_${digest.slice(0, 32)}`;
}

/**
 * The system prompt and first user message of a Chat Completions, Responses or
 * Messages request, or none without a user message to start from.
 */
function conversationOpening(body: Readonly<Record<string, unknown>>): { readonly system: string; readonly user: string } | undefined {
  const system: string[] = [];
  if (typeof body['instructions'] === 'string') system.push(body['instructions']);
  if (body['system'] !== undefined) system.push(contentText(body['system']));
  const turns = Array.isArray(body['messages']) ? body['messages'] : Array.isArray(body['input']) ? body['input'] : undefined;
  if (turns === undefined) return typeof body['input'] === 'string' && body['input'] !== '' ? { system: system.join('\n'), user: body['input'] } : undefined;
  for (const turn of turns) {
    if (turn === null || typeof turn !== 'object') continue;
    const { role, content } = turn as Record<string, unknown>;
    if (role === 'system' || role === 'developer') system.push(contentText(content));
    else if (role === 'user') {
      const user = contentText(content);
      return user === '' ? undefined : { system: system.join('\n'), user };
    }
  }
  return undefined;
}

/** The text of a message's content: a string, or its text parts in order. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap((part) => {
    if (part === null || typeof part !== 'object') return [];
    const text = (part as Record<string, unknown>)['text'];
    return typeof text === 'string' ? [text] : [];
  }).join('\n');
}

/**
 * Who a session is namespaced by: with user management on, the key and the
 * owner and workspace it is attributed to, so a key moved to someone else
 * starts new sessions and every call a session holds is one reader's; without
 * it, the bearer's fingerprint.
 */
export function sessionNamespaceOf(attribution: ObservabilityRequestContext['attribution'], keyHash: string | undefined): string | undefined {
  if (attribution !== undefined) return [attribution.keyId, attribution.userId ?? '', attribution.workspaceId ?? ''].join('\0');
  return keyHash;
}

function optionalHeader(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized === undefined || normalized === '' ? undefined : normalized;
}

function traceCredentialRedactor(credential: string): NonNullable<ObservabilityRequestContext['redactCredential']> {
  const secrets = [credential];
  const escaped = JSON.stringify(credential).slice(1, -1);
  return (value) => {
    const redacted = redactSecretsInValue(value, secrets);
    if (credential.length < 8) {
      // Core leaves short substrings alone to protect unrelated prose. Withhold
      // an affected trace value rather than disclosing even a short legacy key.
      const json = JSON.stringify(redacted);
      if (json?.includes(credential) || json?.includes(escaped)) return undefined;
    }
    return redacted;
  };
}

export type ObservabilityBase = Omit<ObservabilityRequestContext, 'agentName'>;

/**
 * Who a request is labelled and attributed as.
 *
 * `verifier` (user management off): the bearer's install-keyed fingerprint,
 * labelled by the same master-key check `authenticate` makes, since there is
 * no stored plaintext to compare against.
 *
 * `access` (user management on): the inference key `authenticate` verified,
 * or none when the request was refused before a key was identified. The key
 * is named by its public id and attributed to its owner and container as the
 * snapshot projected them, never from a header; and no second HMAC is spent
 * on a fingerprint, because the key id already identifies the key and, unlike
 * a fingerprint, survives its rotation.
 */
export type ObservabilityCaller =
  | { readonly kind: 'verifier' }
  | { readonly kind: 'access'; readonly key: AttributedKey | undefined };

const VERIFIER_CALLER: ObservabilityCaller = { kind: 'verifier' };

export async function observabilityContextForRequest(
  req: { header(name: string): string | undefined },
  config: Pick<GatewayConfig, 'server'>,
  // The SAME env the handler's `authenticate` call resolves the verifier root
  // under, so the observability plane and the auth plane agree on who the
  // caller is.
  env: EnvSource,
  endpoint: ObservabilityRequestContext['endpoint'],
  traceDefault: boolean,
  observabilityEnabled: boolean,
  // A gateway that accepts other key carriers passes the Authorization value it
  // authenticated, normalized to `Bearer <token>`.
  authorization = req.header('authorization'),
  caller: ObservabilityCaller = VERIFIER_CALLER,
  // The request's JSON body as the client sent it, for clients that name a session only there.
  body?: unknown,
): Promise<ObservabilityBase> {
  const trajectoryId = optionalHeader(req.header('x-tokedex-trajectory-id'));
  const traceId = optionalHeader(req.header('x-tokedex-trace-id'));
  const projectId = optionalHeader(req.header('x-tokedex-project-id'));
  const projectName = optionalHeader(req.header('x-tokedex-project-name')) ?? optionalHeader(req.header('x-tokedex-project'));
  const tags = tagsFromHeader(req.header('x-tokedex-tags'));
  let keyHash: string | undefined;
  let keyLabel: string | undefined;
  let attribution: ObservabilityRequestContext['attribution'];
  const token = parseGatewayBearerAuthorization(authorization);
  const redactCredential = token === undefined ? undefined : traceCredentialRedactor(token);
  if (caller.kind === 'verifier') {
    if (token !== undefined) {
      keyHash = await fingerprintSecret(token);
      // The LABEL is derived by the same verifier check auth uses: there is no
      // stored plaintext to compare against. Redact it separately so a label
      // that happens to contain the token cannot suppress the rest of a trace.
      const label = verifyMasterKey(token, config.server.masterKeyVerifier, env)
        ? 'master key'
        : `virtual key ${keyHash.slice(-6)}`;
      const safeLabel = redactCredential?.(label);
      if (typeof safeLabel === 'string') keyLabel = safeLabel;
    }
  } else if (caller.key !== undefined) {
    keyLabel = caller.key.keyId;
    attribution = otelAttributionOf(caller.key);
  }
  const session = requestSessionOf((name) => req.header(name), caller.kind === 'verifier' ? keyHash : sessionNamespaceOf(attribution, undefined), body);
  const trace = resolveRequestTrace(
    {
      trace: req.header('x-tokedex-trace'),
      traceEnabled: req.header('x-tokedex-trace-enabled'),
      traceText: req.header('x-tokedex-trace-text'),
    },
    traceDefault,
    observabilityEnabled
  );
  return {
    endpoint,
    traceEnabled: trace.traceEnabled,
    captureText: trace.captureText,
    ...(redactCredential === undefined ? {} : { redactCredential }),
    ...(trajectoryId !== undefined ? { trajectoryId } : {}),
    ...(traceId !== undefined ? { traceId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(projectName !== undefined ? { projectName } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(keyHash !== undefined ? { keyHash } : {}),
    ...(keyLabel !== undefined ? { keyLabel } : {}),
    ...(attribution !== undefined ? { attribution } : {}),
    ...(session !== undefined ? { session } : {}),
  };
}
