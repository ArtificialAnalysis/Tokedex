// Barrel for the OBS0 control-event contract, exposed via the
// `@tokedex/gateway-dashboard/control-events` subpath. Re-exports the type-only
// DTOs and the runtime validator/enums/privacy-guard so the gateway's mutation
// coordinator and `/control/v1/events` API can import the canonical validator at
// runtime WITHOUT dragging the dashboard's serve/runtime/asset module graph
// through the control plane. Mirrors the `./observability` precedent.

export * from './control-events-dto.js';
export * from './control-events-validate.js';
