// What to do about a failed request: one sentence for each failure the
// observability store can hold, and the dashboard pages where it is fixed.
//
// A refusal is stored under the closed code/status vocabulary of a gateway
// outcome, and one code can stand for several causes (a 404 is an unknown
// model, a model with no provider key, a wrong path or a forgotten previous
// response), so each sentence names every cause rather than guessing one. A
// failed provider call keeps the provider's own status, not the code the
// client was sent, so its guidance reads that status.
//
// PURE AND SELF-CONTAINED, like `sign-in-error-codes.ts`: no imports. The
// gateway's tests check this table against the codes a refusal can be
// stored under, and the dashboard bundles it into the browser.

/** A dashboard page where a failure is fixed. `key` is the refused key's own window. */
export type FixTarget = 'models' | 'providers' | 'pricing' | 'playground' | 'keys' | 'key';

export interface FailureGuide {
  /** What happened and what to change, naming every cause the stored code can stand for. */
  readonly text: string;
  /** Pages to open, most likely first; none where the fix is outside the dashboard. */
  readonly fixes: readonly FixTarget[];
}

/**
 * The codes a refusal is stored under, each with its one status. The last
 * four are legacy values: rows recorded before the public error registry keep
 * them, and each stands for several of today's codes.
 */
export type RefusalCode =
  | 'invalid_request'
  | 'invalid_json'
  | 'previous_response_unsupported'
  | 'invalid_api_key'
  | 'budget_exceeded'
  | 'permission_denied'
  | 'price_unavailable'
  | 'not_found'
  | 'model_not_found'
  | 'previous_response_not_found'
  | 'write_conflict'
  | 'request_too_large'
  | 'continuation_too_large'
  | 'continuation_ceiling_reached'
  | 'unsupported'
  | 'provider_not_served'
  | 'rate_limited'
  | 'internal_error'
  | 'configuration_error'
  | 'fidelity_report_unavailable'
  | 'provider_configuration_error'
  | 'invalid_upstream_response'
  | 'provider_unavailable'
  | 'router_unavailable'
  | 'continuation_capacity'
  | 'continuation_unavailable'
  | 'limits_unavailable'
  | 'provider_timeout'
  | 'authentication_failed'
  | 'payload_too_large'
  | 'unavailable'
  | 'timeout';

export const REFUSAL_GUIDE: Readonly<Record<RefusalCode, FailureGuide & {
  readonly status: number;
  /** The words on a gateway without user management, where its keys differ. */
  readonly withoutUserManagement?: FailureGuide;
}>> = {
  invalid_request: {
    status: 400,
    text: 'The request was not valid for the API it was sent to: for example it names no model, or it sets an option this gateway does not take. Calls recorded before invalid_json existed also used this code for a body that is not valid JSON. Check what the client sent.',
    fixes: [],
  },
  invalid_json: {
    status: 400,
    text: 'The request body was not valid JSON. Check what the client sent.',
    fixes: [],
  },
  previous_response_unsupported: {
    status: 400,
    text: 'The request sent previous_response_id where the gateway cannot continue a response: the endpoint or model has no continuation installed, or the input is neither text nor a list of items. Send the whole conversation instead.',
    fixes: [],
  },
  invalid_api_key: {
    status: 401,
    text: 'The gateway did not accept the key the request sent. Requests to /v1 need an API key: the master key and admin keys do not work there. Otherwise the request sent no key, or two different ones, or the key is unknown, revoked or mistyped, or it is an old secret whose rotation grace period has ended.',
    fixes: ['keys'],
    // Without user management, /v1 takes the master key and the virtual keys.
    withoutUserManagement: {
      text: 'The gateway did not accept the key the request sent. Requests to /v1 need the master key or a virtual key: the request sent no key, or two different ones, or the key is neither of these, for example because it is mistyped or was removed.',
      fixes: ['keys'],
    },
  },
  authentication_failed: {
    status: 401,
    text: 'The gateway did not accept the key the request sent. Requests to /v1 need an API key: the master key and admin keys do not work there. Otherwise the request sent no key, or two different ones, or the key is unknown, revoked or mistyped, or it is an old secret whose rotation grace period has ended.',
    fixes: ['keys'],
    // Without user management, /v1 takes the master key and the virtual keys.
    withoutUserManagement: {
      text: 'The gateway did not accept the key the request sent. Requests to /v1 need the master key or a virtual key: the request sent no key, or two different ones, or the key is neither of these, for example because it is mistyped or was removed.',
      fixes: ['keys'],
    },
  },
  budget_exceeded: {
    status: 402,
    text: "A spending budget that applies to this key refused the request: either the budget has run out, or this request's max_tokens could cost more than the budget has left. The budget may be set on the key, on its owner, on its workspace or on the whole organisation; Playground requests also share a small fixed daily allowance per person, which cannot be raised. Lower max_tokens, wait for the budget to reset (a lifetime budget never does), or raise the budget.",
    fixes: ['key'],
  },
  permission_denied: {
    status: 403,
    text: "This key may not make this request: the key is expired, disabled or suspended, or a model the request named is not on a list of models that applies to it, whether the key's own, its workspace's or the whole organisation's. A custom model must be named on such a list, so a key allowed every model is refused it. Where a list applies, a model id that does not exist, such as a misspelled one, is refused with 403 rather than 404, and so are provider-chosen fallbacks.",
    fixes: ['key'],
  },
  price_unavailable: {
    status: 403,
    text: 'A budget applies to this key, and the gateway could not price every call the request might make, so it cannot count the cost: a model it might call has no price (the model asked for, another deployment or fallback for it, or a fallback the provider would choose), or a hosted tool the request allows, such as web search, has no price for that model. Set a price for the model or mark it free in Pricing. A hosted tool or a provider-chosen fallback cannot be priced there: remove it from the request, or ask whoever manages the budget to let unpriced calls through.',
    fixes: ['pricing'],
  },
  not_found: {
    status: 404,
    text: 'The gateway has no route or resource at this path: for example a wrong URL path, or a model group that is not installed. Calls recorded before model_not_found existed also used this code for a model id that is misspelled, not enabled or has no provider key, and for a previous response id the gateway no longer holds.',
    fixes: ['models', 'providers'],
  },
  model_not_found: {
    status: 404,
    text: 'The gateway has no model by this name for this request: the model id may be misspelled or not enabled, or its provider has no key yet.',
    fixes: ['models', 'providers'],
  },
  previous_response_not_found: {
    status: 404,
    text: 'The gateway no longer holds the previous response id the request sent for this key: it has expired, was never kept, or belongs to another key. Send the whole conversation, or start a new one.',
    fixes: [],
  },
  write_conflict: {
    status: 409,
    text: "The gateway's configuration changed while the request was handled. Retry the request.",
    fixes: [],
  },
  payload_too_large: {
    status: 413,
    text: 'The request is larger than the gateway accepts, or a conversation continued from a previous response has grown past its limit. Send a smaller request, or start a new conversation.',
    fixes: [],
  },
  request_too_large: {
    status: 413,
    text: 'The request is larger than the gateway accepts. Send a smaller request: inline files and images count after base64 encoding.',
    fixes: [],
  },
  continuation_too_large: {
    status: 413,
    text: 'The conversation\'s continuation state exceeds the limits the gateway supports. Start a new conversation, or shorten the history.',
    fixes: [],
  },
  continuation_ceiling_reached: {
    status: 413,
    text: 'A conversation continued from previous responses has grown past its limit. Start a new conversation, or send the history yourself.',
    fixes: [],
  },
  unsupported: {
    status: 422,
    text: 'The model or API cannot do something the request asked for, such as a tool, an input type or a setting it does not support. Try a plain text request in Playground, then add options one at a time.',
    fixes: ['playground'],
  },
  provider_not_served: {
    status: 422,
    text: 'The request named the providers allowed to serve it in x-tokedex-provider (or an SDK\'s providers option), and none of them can: the provider does not serve this model, has no key on this gateway, or a follow-up turn belongs to a provider the request left out. The error lists only providers with a key here that can serve the request as sent: pin one of those, add a key on Providers, or drop the pin. When it lists none, its message says what the providers with keys refuse; change that setting.',
    fixes: ['models', 'providers'],
  },
  rate_limited: {
    status: 429,
    text: 'Too many requests with this key: either its limit of requests a minute was reached (the lower of the key\'s own limit and a per-key maximum set for its workspace or the whole organisation), or, because a budget applies, too many requests from the key, its owner, its workspace or the organisation were running at once. Wait a minute, or for running requests to finish; how many may run at once is a gateway setting.',
    fixes: ['key'],
  },
  internal_error: {
    status: 500,
    text: 'The gateway hit an internal error, or a configuration it could not use. Its log at this time says more.',
    fixes: [],
  },
  configuration_error: {
    status: 500,
    text: "The gateway's own configuration could not serve this request, and the operator must fix it. The gateway's log for the request id names the failure.",
    fixes: [],
  },
  fidelity_report_unavailable: {
    status: 500,
    text: 'The report of how the request was adapted for the model was too large to send in a response header. Send the request with fewer features the model must adapt.',
    fixes: [],
  },
  provider_configuration_error: {
    status: 502,
    text: "The provider did not accept the gateway's credential or account for this model. Check the provider key the model uses.",
    fixes: ['providers'],
  },
  invalid_upstream_response: {
    status: 502,
    text: 'The provider answered with something the gateway could not read. This is usually on the provider\'s side, and a retry often works.',
    fixes: [],
  },
  unavailable: {
    status: 503,
    text: "The provider was unavailable; or the gateway could not reach its own limits or conversation store; or that store was full, holding as many responses kept for later turns as it allows for this key or for the whole gateway. Retry; if it keeps happening, send store: false where a conversation need not continue, and check the provider's status and the gateway's own storage.",
    fixes: [],
  },
  provider_unavailable: {
    status: 503,
    text: "The provider was unavailable: it failed or could not be reached, or every provider key the request may use is cooling down after the provider refused or rate limited it. Retry, and check the provider's status.",
    fixes: [],
  },
  router_unavailable: {
    status: 503,
    text: 'This router has no model it can send the request to. None of its member models is enabled here, or none has the scores the router ranks by. Enable a member model that has those scores, or request a model directly.',
    fixes: ['models'],
  },
  continuation_capacity: {
    status: 503,
    text: 'The gateway\'s conversation store is full: it holds as many responses kept for later turns as it allows for this key or for the whole gateway. Send store: false where a conversation need not continue; kept responses free up as they expire.',
    fixes: [],
  },
  continuation_unavailable: {
    status: 503,
    text: "The gateway could not reach its conversation store in time. Retry; if it keeps happening, check the gateway's own storage, or send store: false where a conversation need not continue.",
    fixes: [],
  },
  limits_unavailable: {
    status: 503,
    text: "The gateway could not reach the spending ledger that enforces this key's budget. Retry; if it keeps happening, check the gateway's own storage.",
    fixes: [],
  },
  timeout: {
    status: 504,
    text: 'The provider took too long to answer. Retry, or send a smaller request.',
    fixes: [],
  },
  provider_timeout: {
    status: 504,
    text: 'The provider took too long to answer. Retry, or send a smaller request.',
    fixes: [],
  },
};

function isRefusalCode(code: string): code is RefusalCode {
  return Object.hasOwn(REFUSAL_GUIDE, code);
}

/** What to do about a refusal on a gateway with or without user management, or null for a code or status the store does not hold. */
export function refusalGuide(error: { readonly httpStatus: number | null; readonly code: string | null } | null | undefined, userManagement: boolean): FailureGuide | null {
  const code = error?.code ?? null;
  if (code === null || !isRefusalCode(code)) return null;
  const guide = REFUSAL_GUIDE[code];
  if (error?.httpStatus !== null && error?.httpStatus !== guide.status) return null;
  return userManagement ? guide : guide.withoutUserManagement ?? guide;
}

const PROVIDER_CREDENTIAL: FailureGuide = {
  text: 'The provider did not accept the credential the call was sent with, or the account behind it has no access to this model. Check the provider key the model uses.',
  fixes: ['providers'],
};
const PROVIDER_RATE_LIMIT: FailureGuide = {
  text: "The provider rate-limited the account the call was sent with. This is the provider's own limit, not one set on a gateway key.",
  fixes: [],
};
const PROVIDER_OUTAGE: FailureGuide = {
  text: 'The provider failed on its side. This is usually brief, and a retry often works.',
  fixes: [],
};

/**
 * What to do about a failed provider call, from the status the provider
 * answered with; null where that status alone does not say (a 400 can be the
 * request or the provider's credential, depending on the provider).
 */
export function providerFailureGuide(error: { readonly httpStatus: number | null } | null | undefined): FailureGuide | null {
  const status = error?.httpStatus ?? null;
  if (status === 401 || status === 403) return PROVIDER_CREDENTIAL;
  if (status === 429) return PROVIDER_RATE_LIMIT;
  if (status !== null && status >= 500) return PROVIDER_OUTAGE;
  return null;
}

/** Who is reading, as far as the fix links need to know. */
export interface FixReader {
  /** False on a gateway without user management, where whoever signs in opens every page. */
  readonly userManagement: boolean;
  /** Whether the reader holds a permission somewhere, as the sidebar asks; read only with user management on. */
  can(permission: string): boolean;
  /** Whether it holds the permission install-wide, as a list served only to unscoped readers asks. */
  canInstallWide(permission: string): boolean;
}

/** The key a refusal was attributed to, as the call list's directory shows it to this reader. */
export interface FixKey {
  readonly id: string;
  /**
   * Its directory entry: absent for a key the reader may not read; a purged
   * key is `deleted`.
   */
  readonly entry: { readonly name: string | null; readonly state: string } | undefined;
}

/** A page to open, or, where the reader may not open it (`href` null), one to ask an administrator about. */
export interface FixLink {
  readonly target: FixTarget;
  readonly page: string;
  readonly href: string | null;
}

/**
 * The pages a reader is offered for a failure. A page needs the permission
 * its sidebar entry needs, so no one is sent to a page that refuses them.
 * The refused key's own window needs a key the reader may read: a key from
 * the configuration file is listed in its workspace instead, and without a
 * key, or for a purged one, the key list stands in. While the key is still
 * being read (`pending`), none is offered.
 */
export function fixLinks(fixes: readonly FixTarget[], reader: FixReader, key: FixKey | null | 'pending'): readonly FixLink[] {
  const links: FixLink[] = [];
  for (const target of fixes) {
    const link = fixLink(target, reader, key);
    if (link !== null && !links.some((other) => other.page === link.page)) links.push(link);
  }
  return links;
}

function fixLink(target: FixTarget, reader: FixReader, key: FixKey | null | 'pending'): FixLink | null {
  // Without user management every page is open to whoever signed in.
  const page = (name: string, href: string, permission: string): FixLink => ({ target, page: name, href: !reader.userManagement || reader.can(permission) ? href : null });
  switch (target) {
    case 'models':
      return page('Models', '/models/', 'catalogue.read');
    case 'providers':
      return page('Providers', '/providers/', 'credentials.read');
    case 'pricing':
      // The Pricing page exists only with user management on.
      return reader.userManagement ? page('Pricing', '/pricing/', 'pricing.read') : null;
    case 'playground':
      return page('Playground', '/playground/', 'playground.use');
    case 'keys':
      return reader.userManagement ? page('API keys', '/api-keys/', 'inference_keys.read') : { target, page: 'Virtual keys', href: '/vkeys/' };
    case 'key':
      if (key === 'pending') return null;
      if (!reader.userManagement || key === null || key.entry?.state === 'deleted') return fixLink('keys', reader, null);
      if (key.entry === undefined) return { target, page: 'the key', href: null };
      return page('the key', `/api-keys/?key=${encodeURIComponent(key.id)}`, 'inference_keys.read');
  }
}
