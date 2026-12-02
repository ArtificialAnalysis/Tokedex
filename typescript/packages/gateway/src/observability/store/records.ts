// Internal, storage-facing record shapes for the observability stores. They
// are the `@tokedex/ports` observability records: the write store persists
// them and the ingest layer applies the text-capture allowlist before one is
// built, so raw prompt, completion or tool text never reaches a backend when
// capture is off. Deliberately not the read-API DTOs
// (`@tokedex/gateway-dashboard/observability`), which are a separate,
// versioned wire contract the read model maps rows onto.
export type {
  CallStatus,
  IngestHealth,
  RetentionBounds,
  StoreStats,
  StoredCall,
  StoredError,
  StoredRequestShape,
  StoredTraceEvent,
  StoredUsage,
} from '@tokedex/ports';
