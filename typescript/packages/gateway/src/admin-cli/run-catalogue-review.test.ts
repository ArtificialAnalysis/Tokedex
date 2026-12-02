import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { onTestFinished, test } from 'vitest';
import { home, storeEnv, seeded, retire, gateway } from './run.fixtures.js';

// Seeding the store and previewing its replacement both resolve the full
// installed catalogue. Run this case independently and allow for CI contention.
test('catalogue reviews print what is removed in full', async () => {
  const root = home();
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  const retired = 'synthetic-retired-model';
  const dialect = retire(await seeded(root), retired);
  const preview = await gateway(['catalogue', 'preview', '--json=review'], storeEnv(root));
  assert.equal(preview.code, 0, preview.stderr);
  assert.ok(!preview.stdout.includes('█'), preview.stdout);
  const review = (JSON.parse(preview.stdout) as { data: { review: Record<string, unknown> } }).data.review;
  assert.deepEqual((review['removed'] as Array<{ publicModelId: string; clientDialectId: string }>).map((entry) => [entry.publicModelId, entry.clientDialectId]), [[retired, dialect]]);
});
