// Google termination never emits `cancelled`, so that arm is inert there.
import type { CanonicalResponse, Termination } from '@tokedex/core/ir';

export function responseStatus(term: Termination): CanonicalResponse['status'] {
  if (term.reason === 'error' || term.reason === 'cancelled') return 'failed';
  if (term.reason === 'length' || term.reason === 'content_filter') return 'incomplete';
  return 'completed';
}
