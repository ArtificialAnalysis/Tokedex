// The observability subsystem's persisted server setting. Additive-optional so
// existing stores round-trip unchanged. `enabled` is the config-level toggle the
// dashboard's one-click "Enable observability" button persists (via the audited
// `PUT /control/observability` mutation); it takes effect on the NEXT restart
// (option 1 — no hot reload).
//
// This is an OPT-OUT: ABSENT means ON (a fresh gateway records
// inference telemetry out of the box); `false` is the deliberate opt-out. The env
// var `TOKEDEX_OBSERVABILITY` (alias `TOKEDEX_OBSERVABILITY_STORE`), when
// PRESENT (non-empty), OVERRIDES this at startup — see
// `resolveObservabilityEnabled` for the precedence.
export interface ObservabilityServerConfig {
  readonly enabled?: boolean;
}

export interface ServerConfig {
  readonly port: number;
  /**
   * `hmac1:v1:<hex>` — the VERIFIER for the bearer token that grants full
   * access to every configured model. NOT the token.
   *
   * The master key is a CHECK-ONLY credential: every use is "does the presented
   * token equal it?", and nothing in the process ever needs the plaintext back.
   * So it is stored the same way the virtual keys are — a keyed one-way digest
   * under the install's verifier root — and a stolen `config.json` yields
   * nothing replayable. See `auth/master-key.ts`.
   */
  readonly masterKeyVerifier: string;
  // The `/v1` request body cap in bytes, a positive integer read at startup.
  // `TOKEDEX_MAX_REQUEST_BYTES` overrides it; absent, 12,000,000. See
  // `resolveMaxRequestBytes`.
  readonly maxRequestBytes?: number;
  // Embedded observability store server settings. Absent → off (unless the env
  // override turns it on). See `ObservabilityServerConfig`.
  readonly observability?: ObservabilityServerConfig;
}

export interface VirtualKey {
  /**
   * Public ULID identifying this key (D1). Safe in logs, dashboards, audit
   * events and URLs. Paired with `verifier`; both present on a live entry.
   *
   * THE LEGACY PLAINTEXT `key` FIELD IS GONE. It stored a live
   * bearer token in `config.json` and `authenticate` matched against it, which
   * made the store readable-secret-bearing no matter what the master key and
   * the provider keys did. There is no compatibility window: a stored record
   * carrying `key` is rejected by the schema.
   */
  readonly keyId?: string;
  /**
   * `hmac1:v1:<hex>` — a keyed verifier over the whole token (D2). The token
   * itself is never stored, so this is all that survives a store compromise,
   * and it is not checkable without the install's verifier root.
   */
  readonly verifier?: string;
  // When present, the key may only address these model names. Absent =
  // all configured models (still narrower than master only by intent;
  // for 1A virtual keys are static).
  readonly allowedModels?: ReadonlyArray<string>;
}

export interface GatewayConfig {
  readonly server: ServerConfig;
  readonly virtualKeys?: ReadonlyArray<VirtualKey>;
  readonly upstreamErrorMessages?: boolean;
}

export type { GatewayProviderKind } from '@tokedex/engine';
