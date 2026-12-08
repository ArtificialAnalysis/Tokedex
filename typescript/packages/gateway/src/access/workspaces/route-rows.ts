// The rows the single gate authorizes the workspaces routes by, under
// `/control/v1/{workspaces,policy,templates}`. A workspace a path names is
// authorized as itself (`workspace`); one outside the caller's reach is the
// 404 an unknown one is, and a caller that holds the row's permission in no
// workspace gets the same 403 for both. The key preview is authorized as the
// mint it previews, and the spend report as the caller's own spend in the
// workspace, not as the workspace.

import { controlRow as row, filteringRows, type RouteRow } from '../contract/index.js';

const WS = '/workspaces/:workspaceId';

export const WORKSPACE_ROUTE_ROWS: readonly RouteRow[] = [
  filteringRows(row('GET', '/workspaces', 'workspaces.read', 'list')),
  row('POST', '/workspaces', 'workspaces.manage', 'install'),
  { ...filteringRows(row('GET', '/workspaces/spend-report', 'spend.read', 'list')), passive: 'when-asked' },
  row('GET', WS, 'workspaces.read', 'workspace'),
  row('PATCH', WS, 'workspaces.manage', 'workspace'),
  row('PUT', `${WS}/guardrail`, 'workspaces.manage', 'workspace'),
  row('PUT', `${WS}/rules`, 'workspace_rules.manage', 'workspace'),
  row('POST', `${WS}/pause`, 'workspaces.manage', 'workspace'),
  row('POST', `${WS}/resume`, 'workspaces.manage', 'workspace'),
  row('POST', `${WS}/archive`, 'workspaces.manage', 'workspace'),
  row('POST', `${WS}/restore`, 'workspaces.manage', 'workspace'),
  // Binding a group hands a role to everyone the provider puts in it. A
  // token may stage the change (POST /staged-changes); only a person applies
  // it, in a stepped-up session, here or on the dashboard's /approve page.
  row('PUT', `${WS}/idp-bindings`, 'idp_bindings.manage', 'workspace', { sessionOnly: true, stepUp: 'always' }),
  // A dry run of POST /control/v1/inference-keys, authorized as that mint
  // is: where its key would land, the caller's own here or the workspace's,
  // so a developer previews exactly the keys they may mint. A refusal is the
  // mint's plain 403, the same for an unknown workspace as for one out of reach.
  row('POST', `${WS}/key-preview`, 'inference_keys.manage', 'key_preview_body'),
  // Who authorized a key and under which rule: its handler shows only a key the reader may read.
  row('GET', `${WS}/keys/:keyId/provenance`, 'workspaces.read', 'workspace'),
  // A developer's report shows their own keys alone, so their own spend there reaches it.
  { ...row('GET', `${WS}/spend-report`, 'spend.read', 'workspace_spend'), passive: 'when-asked' },
  // What the workspace's keys can call: every model the gateway serves, as allowed there.
  row('GET', `${WS}/availability`, 'workspaces.read', 'workspace'),
  row('GET', '/policy', 'workspaces.read', 'install'),
  row('PUT', '/policy', 'workspaces.manage', 'install'),
  row('GET', '/policy/export', 'workspaces.read', 'install'),
  // Which workspaces may call a model: the organisation's, like its policy.
  row('GET', '/policy/model-access', 'workspaces.read', 'install'),
  row('PUT', '/policy/model-access', 'workspaces.manage', 'install'),
  // Which workspaces may call an upstream provider: the organisation's too.
  row('GET', '/policy/provider-access', 'workspaces.read', 'install'),
  row('PUT', '/policy/provider-access', 'workspaces.manage', 'install'),
  // A policy file can rebind identity-provider groups, so planning and
  // applying one are a person's session only, and applying it is stepped up.
  row('POST', '/policy/plan', 'policy.apply', 'install', { sessionOnly: true }),
  row('POST', '/policy/apply', 'policy.apply', 'install', { sessionOnly: true, stepUp: 'always' }),
  filteringRows(row('GET', '/templates', 'workspaces.read', 'list')),
];
