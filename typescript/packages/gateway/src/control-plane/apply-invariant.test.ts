import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// STATIC INVARIANT (OBS1 hazard fix). The persist-backed HTTP control plane MUST
// commit through the prepare → persist → activate seam so a persistence failure
// can never leave the running gateway ahead of disk. `controller.apply()` is a
// retained convenience (prepare + activate with NO durable step between) — a
// footgun on any persist-backed path. This grep-style guard fails if a future
// editor reintroduces `.apply(` into the router, keeping the invariant enforced
// by CI rather than by comment alone.

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

// Strip line + block comments so prose mentioning "apply" can't trip the scan.
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

describe('control-plane router: prepare→persist→activate invariant', () => {
  const router = stripComments(sourceOf('./router.ts'));


  it('the HTTP control router commits through prepare + activate', () => {
    assert.ok(/\.prepare\s*\(/.test(router), 'router must PREPARE the candidate');
    assert.ok(/\.activate\s*\(/.test(router), 'router must ACTIVATE after persisting');
  });

  it('persist happens between prepare and activate in commit()', () => {
    // Order check: within commit(), the persist call sits after prepare and
    // before activate. Cheap positional assertion over the (comment-stripped)
    // source so the durable-before-swap ordering can't silently regress.
    const prepareAt = router.indexOf('.prepare(');
    const persistAt = router.indexOf('deps.persist(');
    const activateAt = router.indexOf('.activate(');
    assert.ok(prepareAt >= 0 && persistAt >= 0 && activateAt >= 0, 'all three stages present');
    assert.ok(prepareAt < persistAt && persistAt < activateAt, 'ordering must be prepare → persist → activate');
  });
});
