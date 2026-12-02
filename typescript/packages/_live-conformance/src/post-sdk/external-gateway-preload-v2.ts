import type { ExternalGatewayNativeRequestPredicateV2 } from './external-gateway-contract-v2.js';

/** Test-only source injected into an unmodified Node or Docker gateway process. */
export function createExternalGatewayPreloadV2(input: {
  readonly proxyEndpoint: string;
  /** Per-run unguessable relay admission capability, not a provider credential. */
  readonly relayCapability: string;
  readonly predicate: ExternalGatewayNativeRequestPredicateV2;
  readonly expectedCredentialSha256: string;
  /** Private test-host file replaced by its owner for each reserved call. */
  readonly callBindingFile?: string;
}): string {
  return [
    "import { createHash } from 'node:crypto';",
    ...(input.callBindingFile === undefined ? [] : ["import { readFileSync } from 'node:fs';", `const bindingFile = ${JSON.stringify(input.callBindingFile)};`, 'const usedCapabilities = new Set();']),
    'let calls = 0;',
    'const nativeFetch = globalThis.fetch;',
    'globalThis.fetch = async (input, init) => {',
    '  const request = new Request(input, init);',
    `  if (request.url !== ${JSON.stringify(input.predicate.url)} || request.method !== ${JSON.stringify(input.predicate.method)}) throw new Error('offline gateway transport rejected an unsealed target');`,
    ...(input.callBindingFile === undefined ? ['  calls += 1;', "  if (calls !== 1) throw new Error('offline gateway transport saw more than one provider attempt');"] : [
      "  const bindingBytes = readFileSync(bindingFile, 'utf8');",
      '  const binding = JSON.parse(bindingBytes);',
      "  if (typeof binding.proxyEndpoint !== 'string' || typeof binding.relayCapability !== 'string' || usedCapabilities.has(binding.relayCapability)) throw new Error('offline gateway transport rejected inactive or repeated call');",
      '  usedCapabilities.add(binding.relayCapability);',
    ]),
    `  const authorization = request.headers.get(${JSON.stringify(input.predicate.authorizationHeader)});`,
    `  if (authorization === null || ${input.predicate.authorizationScheme === 'Bearer' ? "!authorization.startsWith('Bearer ')" : "authorization.length === 0"}) throw new Error('offline gateway transport rejected provider authorization shape');`,
    `  const credential = ${input.predicate.authorizationScheme === 'Bearer' ? 'authorization.slice(7)' : 'authorization'};`,
    `  if (createHash('sha256').update(credential).digest('hex') !== ${JSON.stringify(input.expectedCredentialSha256)}) throw new Error('offline gateway transport rejected provider credential digest');`,
    '  const wire = await request.clone().text();',
    '  const body = JSON.parse(wire);',
    ...(input.predicate.modelLocation === 'body' ? [`  if (body.model !== ${JSON.stringify(input.predicate.model)}) throw new Error('offline gateway transport rejected an unsealed model');`] : []),
    ...(input.predicate.streamLocation === 'body' ? [`  if (${input.predicate.stream ? 'body.stream !== true' : 'body.stream === true'}) throw new Error('offline gateway transport rejected an unsealed stream variant');`] : []),
    ...(input.callBindingFile === undefined ? [] : ["  if (readFileSync(bindingFile, 'utf8') !== bindingBytes) throw new Error('offline gateway call changed during request preparation');"]),
    "  const relayHeaders = new Headers({ 'content-type': 'application/json', 'x-tokedex-post-sdk-auth-shape': 'validated', 'x-tokedex-post-sdk-relay-capability': " + (input.callBindingFile === undefined ? JSON.stringify(input.relayCapability) : 'binding.relayCapability') + " });",
    "  const anthropicVersion = request.headers.get('anthropic-version');",
    "  if (anthropicVersion !== null) relayHeaders.set('anthropic-version', anthropicVersion);",
    "  return nativeFetch(" + (input.callBindingFile === undefined ? JSON.stringify(input.proxyEndpoint) : 'binding.proxyEndpoint') + ", { method: 'POST', headers: relayHeaders, body: wire, signal: request.signal });",
    '};',
  ].join('\n');
}

/**
 * One gateway process serving many cells: each call's binding file also names
 * that call's sealed predicate and credential digest (`perCallBindingV2`), and
 * each call's relay capability is single-use.
 */
export function createPerCallExternalGatewayPreloadV2(input: { readonly callBindingFile: string }): string {
  return [
    "import { createHash } from 'node:crypto';",
    "import { readFileSync } from 'node:fs';",
    `const bindingFile = ${JSON.stringify(input.callBindingFile)};`,
    'const usedCapabilities = new Set();',
    'const nativeFetch = globalThis.fetch;',
    'globalThis.fetch = async (input, init) => {',
    '  const request = new Request(input, init);',
    "  const bindingBytes = readFileSync(bindingFile, 'utf8');",
    '  const binding = JSON.parse(bindingBytes);',
    "  if (binding.sealed === null || typeof binding.sealed !== 'object' || typeof binding.sealed.expectedCredentialSha256 !== 'string' || binding.sealed.predicate === null || typeof binding.sealed.predicate !== 'object') throw new Error('offline gateway transport rejected a call without its sealed predicate');",
    '  const { predicate, expectedCredentialSha256 } = binding.sealed;',
    "  if (request.url !== predicate.url || request.method !== predicate.method) throw new Error('offline gateway transport rejected an unsealed target');",
    "  if (typeof binding.proxyEndpoint !== 'string' || typeof binding.relayCapability !== 'string' || usedCapabilities.has(binding.relayCapability)) throw new Error('offline gateway transport rejected inactive or repeated call');",
    '  usedCapabilities.add(binding.relayCapability);',
    '  const authorization = request.headers.get(predicate.authorizationHeader);',
    "  const bearer = predicate.authorizationScheme === 'Bearer';",
    "  if (authorization === null || (bearer ? !authorization.startsWith('Bearer ') : authorization.length === 0)) throw new Error('offline gateway transport rejected provider authorization shape');",
    '  const credential = bearer ? authorization.slice(7) : authorization;',
    "  if (createHash('sha256').update(credential).digest('hex') !== expectedCredentialSha256) throw new Error('offline gateway transport rejected provider credential digest');",
    '  const wire = await request.clone().text();',
    '  const body = JSON.parse(wire);',
    "  if (predicate.modelLocation === 'body' && body.model !== predicate.model) throw new Error('offline gateway transport rejected an unsealed model');",
    "  if (predicate.streamLocation === 'body' && (predicate.stream ? body.stream !== true : body.stream === true)) throw new Error('offline gateway transport rejected an unsealed stream variant');",
    "  if (readFileSync(bindingFile, 'utf8') !== bindingBytes) throw new Error('offline gateway call changed during request preparation');",
    "  const relayHeaders = new Headers({ 'content-type': 'application/json', 'x-tokedex-post-sdk-auth-shape': 'validated', 'x-tokedex-post-sdk-relay-capability': binding.relayCapability });",
    "  const anthropicVersion = request.headers.get('anthropic-version');",
    "  if (anthropicVersion !== null) relayHeaders.set('anthropic-version', anthropicVersion);",
    "  return nativeFetch(binding.proxyEndpoint, { method: 'POST', headers: relayHeaders, body: wire, signal: request.signal });",
    '};',
  ].join('\n');
}

export function perCallBindingV2(input: Readonly<{ proxyEndpoint: string; relayCapability: string; predicate: ExternalGatewayNativeRequestPredicateV2; expectedCredentialSha256: string }>): string {
  return JSON.stringify({ proxyEndpoint: input.proxyEndpoint, relayCapability: input.relayCapability, sealed: { predicate: input.predicate, expectedCredentialSha256: input.expectedCredentialSha256 } });
}
