// The User Management contract: the vocabulary the foundation and the
// workspaces model share. Control-side only; the request path reads the
// subset it needs from `auth/access-types.ts`.

export * from './ids.js';
export * from './permissions.js';
export * from './principals.js';
export * from './keys.js';
export * from './entities.js';
export * from './identity.js';
export * from './budgets.js';
export * from './audit.js';
export * from './errors.js';
export * from './http.js';
export * from './fields.js';
export * from './routes.js';
export * from './snapshot.js';
export * from './tx.js';
export { canonicalJson } from '../../canonical-json.js';
export type {
  AccessAuthResult,
  AccessAuthority,
  AccessAuthorityHolder,
  AccessSnapshot,
  InferenceAuthContext,
  InferenceKeyAuth,
  InferenceKeyDenial,
  KeyAttribution,
  KeyDecision,
  KeyUsageRecorder,
  DeniedModels,
  DeniedProviders,
  ModelLayers,
  SnapshotSecret,
} from '../../auth/access-types.js';
export { DEFAULT_WORKSPACE_ID, NO_DENIED_MODELS, NO_DENIED_PROVIDERS } from '../../auth/access-types.js';
