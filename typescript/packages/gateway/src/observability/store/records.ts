// Internal, storage-facing record shapes for the observability stores. They
// are the `@tokedex/ports` observability records: the write store persists
// them and the ingest layer applies the text-capture allowlist before one is
// built, so raw prompt, completion or tool text never reaches a backend when
// capture is off. Deliberately not the read-API DTOs
// (`@tokedex/ports/observability-dto`), which are a separate,
// versioned wire contract the read model maps rows onto.
import type { IngestHealth, RetentionBounds, StoreStats } from '@tokedex/ports';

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

/** The status snapshot that the read API maps onto its `StoreStatus` DTO. */
export interface EmbeddedStoreStatus {
  readonly enabled: true;
  readonly captureText: boolean;
  readonly stats: StoreStats;
  readonly retention: RetentionBounds;
  readonly ingest: IngestHealth;
}
